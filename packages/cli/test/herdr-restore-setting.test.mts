import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { parse } from "smol-toml";
import { herdrConfigWithRestoreOff, herdrRestoreKept, keepHerdrRestoreOff, putHerdrRestoreBack } from "../src/herdr-restore-setting.ts";
import { recoverMemberHerdrConfig } from "../src/member-herdr-restore.ts";
import { setRestartResume, settleRestartPair } from "../src/herdr-restart-switch.ts";

/** The parser's tables have no prototype, which a strict comparison tells from a plain object. */
const plain = (text: string) => JSON.parse(JSON.stringify(parse(text))) as { session?: { resume_agents_on_restore?: boolean }; keys?: object };
const ON = "# mine\n[session]\nresume_agents_on_restore = true # keep\n";

async function machine(context: TestContext, config?: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "cairn-restore-")));
  context.after(async () => await rm(home, { recursive: true, force: true }));
  const herdr = join(home, ".config", "herdr");
  await mkdir(herdr, { recursive: true });
  const path = join(herdr, "config.toml");
  if (config !== undefined) await writeFile(path, config, { mode: 0o600 });
  const paths = { home, herdr, configPath: join(home, "cairn.json") };
  const read = async () => await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return {
    paths, path, read,
    keep: async () => await keepHerdrRestoreOff(paths, process.platform, nodeConfigWriteOperations),
    back: async () => await putHerdrRestoreBack(paths, process.platform, nodeConfigWriteOperations),
    upgrade: async () => await recoverMemberHerdrConfig(paths, process.platform, nodeConfigWriteOperations),
  };
}

void test("the restore setting is added to any config that takes a line, and nothing else changes", () => {
  for (const text of ["", "onboarding = false", "[keys]\nprefix = \"a\"\n", "[session]\nname = \"a\"\n", "[ session ] # mine\r\nname = \"a\"\r\n", "[session]", ON]) {
    const edited = herdrConfigWithRestoreOff(text);
    assert.ok(edited !== undefined, JSON.stringify(text));
    const before = plain(text);
    assert.deepEqual(plain(edited), { ...before, session: { ...before.session, resume_agents_on_restore: false } });
    for (const line of text.split(/\r?\n/u).filter((kept) => !kept.startsWith("resume_agents"))) assert.ok(edited.includes(line), line);
    assert.equal(edited.replaceAll("\r\n", "").includes("\n"), !text.includes("\r\n"));
  }
});

void test("a config no line edit fits is left as it was and keeps nothing", async (context) => {
  for (const config of ["session = { resume_agents_on_restore = true }\n", "session = 3\n", "not toml [\n"]) {
    const made = await machine(context, config);
    assert.equal((await made.keep()).state, "unchanged", config);
    assert.deepEqual([await made.read(), await herdrRestoreKept(made.paths)], [config, false]);
  }
});

void test("the first value is kept once and an ordinary upgrade leaves it alone", async (context) => {
  const made = await machine(context, ON);
  assert.deepEqual(await made.keep(), { state: "off", changed: true });
  assert.deepEqual(await made.keep(), { state: "off", changed: false });
  await made.upgrade();
  assert.match(await made.read() ?? "", /resume_agents_on_restore = false # keep/u);
  await made.back();
  assert.deepEqual([await made.read(), await herdrRestoreKept(made.paths)], [ON, false]);
});

void test("putting the setting back after other lines changed gives the earlier value", async (context) => {
  for (const [config, earlier] of [[ON, true], ["[session]\nname = \"a\"\n", undefined], [undefined, undefined], ["[session]\nresume_agents_on_restore = false\n", false]] as const) {
    const made = await machine(context, config);
    await made.keep();
    await made.upgrade();
    await writeFile(made.path, `${await made.read()}[keys]\nprefix = "b"\n`);
    await made.back();
    const after = plain(await made.read() ?? "");
    assert.deepEqual([after.session?.resume_agents_on_restore, after.keys], [earlier, { prefix: "b" }]);
  }
});

void test("a machine that had no config has none again", async (context) => {
  const made = await machine(context);
  await made.keep();
  await made.keep();
  await made.back();
  assert.equal(await made.read(), undefined);
  await made.back();
});

void test("a backup an earlier upgrade left open is put back before the value is kept", async (context) => {
  const made = await machine(context, "[session]\nresume_agents_on_restore = false\n");
  await writeFile(join(made.paths.herdr, "config.toml.cairn-member-restore.json"),
    JSON.stringify({ original: ON, disabled: "[session]\nresume_agents_on_restore = false\n", mode: 0o600 }), { mode: 0o600 });
  await made.keep();
  assert.equal(await herdrRestoreKept(made.paths), true);
  await made.back();
  assert.equal(await made.read(), ON);
});

void test("a value a person turned on again is turned off, and the first one is still the one kept", async (context) => {
  const made = await machine(context, "[session]\nname = \"a\"\n");
  await made.keep();
  await writeFile(made.path, ON);
  assert.deepEqual(await made.keep(), { state: "off", changed: true });
  await made.back();
  assert.deepEqual(plain(await made.read() ?? "").session, {});
});

void test("putting back leaves a removed config removed and drops the backup", async (context) => {
  const made = await machine(context, ON);
  await made.keep();
  await rm(made.path);
  await made.back();
  assert.deepEqual([await made.read(), await herdrRestoreKept(made.paths)], [undefined, false]);
});

void test("a config that exists keeps its mode through both edits", { skip: process.platform === "win32" }, async (context) => {
  const made = await machine(context, ON);
  await chmod(made.path, 0o640);
  await made.keep();
  assert.equal((await stat(made.path)).mode & 0o777, 0o640);
  await chmod(made.path, 0o644);
  await made.back();
  assert.equal((await stat(made.path)).mode & 0o777, 0o644);
});

const switching = { platform: process.platform, writeOperations: nodeConfigWriteOperations };

/** An install's config on disk, with or without the switch. */
const written = async (path: string, switched: boolean) => {
  await writeFile(path, JSON.stringify({ connector: switched ? { restartResume: {} } : {} }));
};

void test("the switch names the installed Herdr files, and is left unwritten where the restore cannot be turned off", async (context) => {
  const made = await machine(context, ON);
  const config = { connector: {} } as Parameters<typeof setRestartResume>[0];
  await setRestartResume(config, made.paths, "/bin/herdr");
  assert.deepEqual(config.connector?.restartResume, { executable: "/bin/herdr", configPath: made.path, installConfigDirectory: made.paths.herdr });
  const unfit = await machine(context, "session = 3\n");
  const left = { connector: {} } as Parameters<typeof setRestartResume>[0];
  await setRestartResume(left, unfit.paths, "/bin/herdr");
  assert.equal(left.connector?.restartResume, undefined);
  const odd = await machine(context, "[session]\nresume_agents_on_restore = 3\n");
  await setRestartResume(left, odd.paths, "/bin/herdr");
  assert.equal(left.connector?.restartResume, undefined);
});

void test("a config that can no longer be edited keeps an earlier switch, and says which side restores", { skip: process.platform === "win32" }, async (context) => {
  const made = await machine(context);
  const real = join(made.paths.home, "real.toml");
  await writeFile(real, ON.replace("= true", "= false"));
  await symlink(real, made.path);
  await written(made.paths.configPath, true);
  const lines: string[] = [];
  const config = { connector: {} } as Parameters<typeof setRestartResume>[0];
  await setRestartResume(config, made.paths, "/bin/herdr", line => lines.push(line));
  assert.equal(config.connector?.restartResume?.executable, "/bin/herdr");
  await settleRestartPair(made.paths, { ...switching, print: (line: string) => lines.push(line) });
  assert.match(lines.join("\n"), /^Herdr's config was not edited: [^\n]+ Its restore is off, so Cairn keeps restarting agents\.$/u);
  await writeFile(real, ON);
  await setRestartResume(config, made.paths, "/bin/herdr", line => lines.push(line));
  assert.match(lines.at(-1) ?? "", /^Herdr keeps restoring agents itself: /u);
});

void test("Herdr's setting follows the config on disk, both ways", async (context) => {
  const made = await machine(context, ON);
  const lines: string[] = [];
  const saying = { ...switching, print: (line: string) => lines.push(line) };
  await written(made.paths.configPath, true);
  for (let run = 0; run < 2; run += 1) await settleRestartPair(made.paths, saying);
  assert.deepEqual([lines, await herdrRestoreKept(made.paths)], [["Turned off Herdr's own agent restore. Cairn restarts the agents it started; others come back as a shell."], true]);
  await written(made.paths.configPath, false);
  await settleRestartPair(made.paths, saying);
  assert.deepEqual([await made.read(), await herdrRestoreKept(made.paths)], [ON, false]);
});

void test("only a kept value is put back, so an open upgrade's backup stays for its own recovery", async (context) => {
  const off = ON.replace("= true", "= false");
  const made = await machine(context, off);
  const backup = join(made.paths.herdr, "config.toml.cairn-member-restore.json");
  const open = JSON.stringify({ original: ON, disabled: off, mode: 0o600 });
  await writeFile(backup, open, { mode: 0o600 });
  await written(made.paths.configPath, false);
  await settleRestartPair(made.paths, switching);
  assert.deepEqual([await made.read(), await readFile(backup, "utf8")], [off, open]);
});

void test("a put-back that fails says why and what to do, and an unreadable config changes nothing", async (context) => {
  const made = await machine(context, ON);
  const lines: string[] = [];
  const saying = { ...switching, print: (line: string) => lines.push(line) };
  await written(made.paths.configPath, true);
  await settleRestartPair(made.paths, switching);
  const off = await made.read();
  await writeFile(made.paths.configPath, "not a config");
  await settleRestartPair(made.paths, saying);
  assert.equal(await made.read(), off);
  assert.match(lines.splice(0)[0] ?? "", /^Herdr's restore setting was left as it is: .* cannot be read \(SyntaxError\)\. .*by hand; the earlier value is in /u);
  await writeFile(made.path, "not toml [\n");
  await written(made.paths.configPath, false);
  await settleRestartPair(made.paths, saying);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^Herdr's restore setting was not put back: .*TOML.*\. Set resume_agents_on_restore in .*config\.toml by hand; the earlier value is in /u);
  assert.doesNotMatch(lines[0] ?? "", /Retry|\n/u);
  // The same parser error on the way to "off" is cut to its first line too.
  await written(made.paths.configPath, true);
  await settleRestartPair(made.paths, saying);
  assert.match(lines[1] ?? "", /^Herdr still restores agents itself: .*TOML/u);
  assert.doesNotMatch(lines[1] ?? "", /\n/u);
});

void test("an unreadable config is spoken of only where a value was kept, and by the error's code", async (context) => {
  const made = await machine(context, ON);
  const lines: string[] = [];
  const saying = { ...switching, print: (line: string) => lines.push(line) };
  // A folder where the config belongs reads as an error that has a code.
  await mkdir(made.paths.configPath);
  await settleRestartPair(made.paths, saying);
  assert.deepEqual([lines, await made.read()], [[], ON]);
  await keepHerdrRestoreOff(made.paths, process.platform, nodeConfigWriteOperations);
  await settleRestartPair(made.paths, saying);
  assert.match(lines[0] ?? "", /cannot be read \(EISDIR\)/u);
});
