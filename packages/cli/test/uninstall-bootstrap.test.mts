import assert from "node:assert/strict";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { join, sep } from "node:path";
import { recordReceipt } from "@cairn/contract/install-receipt";
import { EMPTY_USER_PATH, runUninstallCommand } from "./support/isolated-install-commands.mts";
import { GH_HELPER_KEYS, HELPER_RECORD, applyBootstrap, planBootstrap, gitGlobalConfig, type GitGlobalConfig, type UserPath } from "../src/uninstall-bootstrap.ts";
import { GH_HELPER_KEYS as BOOTSTRAP_HELPER_KEYS, helperRecordPath } from "../../../scripts/bootstrap-tools.mts";
import { finishTests, test } from "./support/shared-test-powershell.mts";
// Direct imports keep these cases in the Windows PR selection when uninstall sources change.
import "../src/herdr-signing/mac-tools.ts";
import "../src/install-shared-types.ts";
import "../src/model-gateway-install.ts";
import "../src/uninstall-mcp.ts";
import "../src/uninstall-plan.ts";
import "../src/uninstall-mux.ts";
import "../src/uninstall-legacy-corpus.ts";
import "../src/uninstall-gateway.ts";
import "../src/model-gateway-runtime.ts";
import "../src/snapshot-key-marker.ts";
import "../src/host-install-materials.ts";
import "../src/corpus-init.ts";
import "../src/uninstall-services.ts";
import "../src/outside-command.ts";
import "../src/setup-command-runner.ts";
import "../src/uninstall-command.ts";
import "../src/uninstall-receipt.ts";
import { sandbox, scratchHome, uninstallContext, fakeGit, uninstall, put, windowsServices, entryAt } from "./support/uninstall-fixture.mts";

void test("CAI-3187: uninstall names the packages the bootstrap installed, with their removal command, and removes none", async () => sandbox(async (fixture) => {
  const local = join(fixture.root, "local");
  const windows = await windowsServices(fixture);
  await put(join(local, "Cairn", "bootstrap-installs.json"), JSON.stringify({ version: 1, winget: ["Git.Git", "GitHub.cli"] }));
  assert.equal(await runUninstallCommand(["--yes"], { ...windows.context, environment: { ...fixture.context.environment, LOCALAPPDATA: local } }), 0, fixture.output.join("\n"));
  for (const id of ["Git.Git", "GitHub.cli"]) assert.ok(fixture.output.some((line) => line.startsWith("Kept ") && line.endsWith(`Remove it with: winget uninstall --id ${id} --exact --scope user`)), fixture.output.join("\n"));
  assert.equal(await entryAt(join(local, "Cairn", "bootstrap-installs.json")), undefined);
}));

const GH_HELPER = "!'/tools/gh' auth git-credential";

function fakeUserPath(entries: readonly string[]) {
  const path = [...entries];
  const userPath: UserPath = { entriesInside: (root, remove) => {
    const inside = path.filter((entry) => entry === root || entry.startsWith(`${root}${sep}`));
    if (remove) path.splice(0, path.length, ...path.filter((entry) => !inside.includes(entry)));
    return Promise.resolve(inside);
  } };
  return { path, userPath };
}

void test("CAI-3160 win32: uninstall takes Cairn's entries out of the user Path, and an unreadable Path is named, never taken for clean", async () => sandbox(async (fixture) => {
  const local = join(fixture.root, "local");
  const windows = await windowsServices(fixture);
  const cairnEntries = [join(local, "Cairn", "bin"), join(local, "Cairn", "tools", "herdr-0.9.1")];
  const agentEntry = join(fixture.paths.home, ".local", "bin");
  const { path, userPath } = fakeUserPath([cairnEntries[0]!, "C:\\Other\\bin", cairnEntries[1]!, agentEntry]);
  const context = { ...windows.context, environment: { ...fixture.context.environment, LOCALAPPDATA: local }, userPath };
  assert.equal(await runUninstallCommand([], context), 1);
  assert.ok(fixture.output.includes(`Would remove ${cairnEntries[0]!} from your user Path.`), fixture.output.join("\n"));
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  assert.deepEqual(path, ["C:\\Other\\bin", agentEntry]);
  assert.ok(fixture.output.includes(`Kept ${agentEntry} in your user Path: setup added it for the agent CLIs; remove it in Environment Variables if you remove them.`), fixture.output.join("\n"));
  for (const entry of cairnEntries) assert.ok(fixture.output.includes(`Removed ${entry} from your user Path.`), fixture.output.join("\n"));
  fixture.output.length = 0;
  assert.equal(await runUninstallCommand(["--yes"], context), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), fixture.output.join("\n"));
  fixture.output.length = 0;
  const unreadable: UserPath = { entriesInside: () => Promise.reject(new Error("registry access denied")) };
  assert.equal(await runUninstallCommand(["--yes"], { ...context, userPath: unreadable }), 0, fixture.output.join("\n"));
  assert.ok(!fixture.output.includes("Nothing to remove.") && fixture.output.some((line) => line.includes("registry access denied")), fixture.output.join("\n"));
}));

void test("CAI-3160: uninstall restores the Git credential helpers the bootstrap recorded, and names gh's helper when there is no record", async () => sandbox(async (fixture) => {
  const record = join(fixture.paths.home, ".local", "share", "cairn", HELPER_RECORD);
  const [github, gist] = GH_HELPER_KEYS;
  const { values, git } = fakeGit({ [github]: ["", GH_HELPER], [gist]: ["", GH_HELPER] });
  await put(record, JSON.stringify({ version: 1, before: { [github]: [], [gist]: ["store"] }, after: { [github]: ["", GH_HELPER], [gist]: ["", GH_HELPER] } }));
  assert.equal(await runUninstallCommand([], { ...uninstallContext(fixture), git }), 1);
  assert.ok(fixture.output.includes(`Would remove the Git credential helper ${github}.`) && fixture.output.includes(`Would restore the Git credential helper ${gist}.`), fixture.output.join("\n"));
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { git }), 0, fixture.output.join("\n"));
  assert.deepEqual(Object.fromEntries(values), { [gist]: ["store"] });
  await assert.rejects(lstat(record), { code: "ENOENT" });
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { git }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), fixture.output.join("\n"));
  values.set(github, ["", GH_HELPER]);
  for (const run of [1, 2]) {
    fixture.output.length = 0;
    assert.equal(await uninstall(fixture, { git }), 0, fixture.output.join("\n"));
    const named = `Kept the Git credential helper ${github}: no record shows setup set it. Remove it with: git config --global --unset-all ${github}`;
    assert.ok(fixture.output.includes(named) && !fixture.output.includes("Nothing to remove."), `${String(run)}\n${fixture.output.join("\n")}`);
  }
  assert.deepEqual(values.get(github), ["", GH_HELPER]);
  // A helper that is not gh's is the user's own and is never named.
  values.set(github, ["osxkeychain"]);
  fixture.output.length = 0;
  assert.equal(await uninstall(fixture, { git }), 0, fixture.output.join("\n"));
  assert.ok(fixture.output.includes("Nothing to remove."), fixture.output.join("\n"));
}));

void test("CAI-3160 smoke: real git restores a recorded credential helper in an isolated home", async () => sandbox(async (fixture) => {
  const git = gitGlobalConfig(fixture.context.environment);
  const [github, gist] = BOOTSTRAP_HELPER_KEYS;
  await git.replace(github, ["", GH_HELPER]);
  assert.deepEqual(await git.read(github), ["", GH_HELPER]);
  await put(helperRecordPath(join(fixture.paths.home, ".local", "share", "cairn", "tools")), JSON.stringify({ version: 1, before: { [github]: ["store"] }, after: { [github]: ["", GH_HELPER] } }));
  assert.equal(await uninstall(fixture, { git }), 0, fixture.output.join("\n"));
  assert.deepEqual([await git.read(github), await git.read(gist)], [["store"], []]);
  assert.match(await readFile(join(fixture.paths.home, ".gitconfig"), "utf8"), /helper = store/u);
}));

void test("CAI-3180: unresolved helpers keep their records while uninstall finishes", async () => sandbox(async (fixture) => {
  const root = join(fixture.paths.home, ".local", "share", "cairn");
  const key = GH_HELPER_KEYS[0];
  const record = join(root, HELPER_RECORD);
  await put(record, JSON.stringify({ before: { [key]: ["store"] }, after: { [key]: [GH_HELPER] } }));
  const { git, values } = fakeGit({ [key]: [GH_HELPER] });
  const inputs = { root, tools: join(root, "tools"), bin: join(root, "bin"), agentFolders: [], platform: "darwin" as const,
    profileFolders: [], protectedRoots: [], git, userPath: EMPTY_USER_PATH };
  const denied = { ...git, checkEditable: () => Promise.reject(new Error("Git config is protected")) };
  let removedPath = false;
  const windows = { ...inputs, platform: "win32" as const, git: denied,
    userPath: { entriesInside: (_root: string, remove: boolean) => { removedPath ||= remove; return Promise.resolve(["cairn-tools"]); } } };
  const protectedPlan = await planBootstrap(windows);
  await applyBootstrap(protectedPlan, windows, () => {});
  assert.equal(removedPath, true);
  assert.match(protectedPlan.remaining.join("\n"), /Recorded before: \["store"\]/u);
  assert.ok(protectedPlan.remaining.some((line) => line.includes(key) && line.includes("git config --global --add") && line.includes("'store'")));
  const plan = await planBootstrap(inputs);
  values.set(key, ["user-helper"]);
  await applyBootstrap(plan, inputs, () => {});
  assert.match(plan.remaining.join("\n"), /Recorded before: \["store"\]/u);
  assert.deepEqual(values.get(key), ["user-helper"]);
  values.set(key, [GH_HELPER]);
  const broken: GitGlobalConfig = { ...git, replace: () => { values.delete(key); return Promise.reject(new Error("add failed")); } };
  await applyBootstrap(plan, { ...inputs, git: broken }, () => {});
  const rerun = await planBootstrap(inputs);
  assert.match(rerun.remaining.join("\n"), /restore it manually/u);
  await applyBootstrap(rerun, inputs, () => {});
  const profile = join(fixture.paths.home, ".zprofile");
  await put(profile, `export PATH='${root}/tools/node':"$PATH"\n`);
  await recordReceipt(fixture.context.environment, "darwin", "bootstrap", { kind: "line", path: profile, text: `export PATH='${root}/tools/node':"$PATH"` }, "shared");
  const named = join(fixture.paths.home, ".cairn", "setup-check", "result.json");
  await put(named, "{}");
  assert.equal(await uninstall(fixture, { git }), 0, fixture.output.join("\n"));
  assert.equal(await readFile(profile, "utf8"), "");
  await assert.rejects(readFile(named), { code: "ENOENT" });
  assert.match(fixture.output.join("\n"), /Recorded before: \["store"\]/u);
  assert.ok(await readFile(record, "utf8"));
}));

void test("CAI-3180: Git config in a checkout is named and a failed staged add preserves its bytes", async () => scratchHome(async ({ root: scratch, home }) => {
  const config = join(home, ".gitconfig");
  const original = "[credential]\n helper = store\n";
  await put(config, original);
  const commands: string[][] = [];
  const git = gitGlobalConfig({ HOME: home }, async (_environment, argumentsList) => {
    commands.push([...argumentsList]);
    if (argumentsList.includes("--unset-all")) await writeFile(argumentsList[2]!, "[credential]\n");
    return { code: argumentsList.includes("--add") ? 1 : 0, stdout: "" };
  });
  await assert.rejects(git.replace(GH_HELPER_KEYS[0], ["store"]), /cannot change Git setting/u);
  assert.equal(await readFile(config, "utf8"), original);
  assert.equal(commands.length, 2);
  await put(`${config}.lock`, "another Git write");
  await assert.rejects(git.replace(GH_HELPER_KEYS[0], ["store"]), { code: "EEXIST" });
  assert.equal(await readFile(`${config}.lock`, "utf8"), "another Git write");
  await mkdir(join(home, ".git"));
  await assert.rejects(git.checkEditable([]), /Git config is protected/u);
  assert.equal(commands.length, 2);
  const alias = join(scratch, "global-config");
  await linkDirectory(home, alias);
  await assert.rejects(gitGlobalConfig({ HOME: home, GIT_CONFIG_GLOBAL: join(alias, ".gitconfig") }).checkEditable([]), /Git config is protected/u);
}));

void test("CAI-3713: bootstrap undo keeps preexisting PATH lines without synthesizing replacements", async () => scratchHome(async ({ home, environment }) => {
  const root = join(home, ".local", "share", "cairn");
  const tools = join(root, "tools");
  const agent = join(home, ".local", "bin");
  const user = join(home, "user-bin");
  const profile = join(home, ".zprofile");
  const combined = `export PATH='${tools}/node':'${agent}':"$PATH"`;
  const mixed = `export PATH='${tools}/node':'${user}':"$PATH"`;
  await put(join(user, "gh"), "user gh");
  const standalone = `export PATH='${agent}':"$PATH"`;
  await put(profile, `${standalone}\n${combined}\n${mixed}\n`);
  await recordReceipt(environment, "darwin", "bootstrap", { kind: "line", path: profile, text: combined }, "shared");
  const inputs = { root, tools, bin: join(root, "bin"), agentFolders: [agent], platform: "darwin" as const,
    profileFolders: [home, `${home}/.`], protectedRoots: [], git: fakeGit().git, userPath: EMPTY_USER_PATH };
  const plan = await planBootstrap(inputs);
  assert.equal(plan.profiles.length, 1);
  await applyBootstrap(plan, inputs, () => {});
  assert.equal(await readFile(profile, "utf8"), `${standalone}\n${mixed}\n`);
  const homebrew = `export PATH='${agent}':'${tools}/node':'/opt/homebrew/bin':"$PATH"`;
  await put(profile, `${standalone}\n${homebrew}\n${mixed}\n`);
  await recordReceipt(environment, "darwin", "bootstrap", { kind: "line", path: profile, text: homebrew }, "shared");
  assert.deepEqual((await planBootstrap(inputs)).remaining, [`Kept ${profile}: it holds the line Cairn added, ${mixed}; delete that line by hand.`]);
  const receipt = join(root, "install-receipt.jsonl");
  await rm(receipt);
  await mkdir(receipt);
  await put(profile, `${combined}\n${mixed}\n`);
  assert.deepEqual((await planBootstrap(inputs)).profiles[0]?.lines, [combined]);
}));

void test("CAI-3180: a failed agent Path read names the agent folder", async () => scratchHome(async ({ home }) => {
  const root = join(home, "Cairn");
  const agent = join(home, ".local", "bin");
  const plan = await planBootstrap({ root, tools: join(root, "tools"), bin: join(root, "bin"), agentFolders: [agent], platform: "win32",
    profileFolders: [], protectedRoots: [], git: fakeGit().git, userPath: { entriesInside: (folder) => folder === root ? Promise.resolve([]) : Promise.reject(new Error("denied")) } });
  assert.deepEqual(plan.remaining, [`User Path unchecked under ${agent}: denied.`]);
}));

await finishTests();
