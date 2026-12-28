import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MANAGED_CODEX_VERSION } from "@cairn/contract/fleet";
import { oneComputerResults } from "../../../ci/one-computer-result.mts";
import { routeAccount } from "../support/install-preflight.mts";
import { dayParts, oneComputerAccount, removeCodex, removeGitHubSignIn, requireAccountSteps, requireThrowawayGuest, type Part, type SystemResult } from "../support/one-computer.mts";
import { claudeSettings, claudeState, pointAgentsAtStandIn } from "../support/stand-in-model.mts";
import { windowsHarnessDirectory } from "../support/install-windows-attempt.mts";
import { fakeWindowsMachine } from "./support/windows-machine.fixture.mts";

const environment = (context: TestContext, values: Record<string, string>) => {
  const before = Object.keys(values).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, values);
  context.after(() => { for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
};
const temporaryHome = async (context: TestContext) => {
  const home = await mkdtemp(join(tmpdir(), "one-computer-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, ".codex"));
  await writeFile(join(home, ".codex", "auth.json"), "{}");
  return home;
};
const at = (directory: string) => ({ found: true, command: "codex", directory, executable: join(directory, "codex"), environment: {} }) as const;
const absent = { found: false, command: "codex", absent: true, detail: "Service PATH did not contain codex" } as const;
const product = { CAIRN_PRODUCT_BROWSER_FAILURE: "off" };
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
  // Each can name the real sign-in folder of the computer that runs this test.
  environment(context, { GH_CONFIG_DIR: "", XDG_CONFIG_HOME: "", APPDATA: "" });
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
    const folder = join(home, ".config", "gh");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "hosts.yml"), "fixture");
    await assert.rejects(removeGitHubSignIn(home, unexpected, platform), reason);
    environment(context, { CAIRN_MACOS_GUEST: "1", GH_CONFIG_DIR: folder });
    await assert.rejects(removeGitHubSignIn(join(home, ".codex"), unexpected, "darwin"), /is outside the guest's home folder/u);
    assert.equal(await readFile(join(folder, "hosts.yml"), "utf8"), "fixture");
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

void test("only an account with steps may start a guest, on each system by itself, and the others are named", async context => {
  const directory = await mkdtemp(join(tmpdir(), "one-computer-route-")), output = join(directory, "output"), summary = join(directory, "summary");
  context.after(() => rm(directory, { recursive: true, force: true }));
  context.mock.method(console, "log", () => undefined);
  for (const [account, systems] of [["claude", ["macos", "windows"]], ["codex", []], ["gemini", []]] as const) {
    environment(context, { CAIRN_ONE_COMPUTER_ACCOUNT: account, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary });
    await Promise.all([output, summary].map(path => writeFile(path, "")));
    await routeAccount();
    assert.equal(await readFile(output, "utf8"), systems.map(system => `${system}=true\n`).join(""), account);
    assert.equal(await readFile(summary, "utf8"), systems.length ? "" : `${account}, macos: not tested (no steps for this account yet)\n${account}, windows: not tested (no steps for this account yet)\n`);
    for (const system of ["macos", "windows"] as const) {
      const choose = () => requireAccountSteps(system, { CAIRN_ONE_COMPUTER_ACCOUNT: account, ...product });
      if (systems.length) assert.equal(choose(), account);
      else assert.throws(choose, new RegExp(`^Error: The account ${account} has no steps on ${system} yet$`, "u"));
    }
  }
  for (const off of [{}, { CAIRN_ONE_COMPUTER_ACCOUNT: "" }]) assert.equal(oneComputerAccount(off), undefined);
  assert.throws(() => oneComputerAccount({ CAIRN_ONE_COMPUTER_ACCOUNT: "true" }), /must be empty, claude, codex, gemini, not true/u);
  process.env.CAIRN_ONE_COMPUTER_ACCOUNT = "";
  await assert.rejects(routeAccount(), /missing CAIRN_ONE_COMPUTER_ACCOUNT/u);
});

void test("Windows inventory leaves only Claude in a reset guest, and refuses another account or machine before it changes anything", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  const guest = { CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1" };
  for (const [account, proof, failure] of [
    ["claude", { ...guest, CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "" }, /missing CAIRN_WINDOWS_GUEST_RESET_ATTEMPT/u],
    ["codex", guest, /The account codex has no steps on windows yet/u],
    ["claude", { ...guest, CAIRN_PRODUCT_BROWSER_FAILURE: "" }, /A one-computer run needs CAIRN_PRODUCT_BROWSER_FAILURE/u],
    ["claude", guest, undefined], ["", {}, undefined],
  ] as const) {
    const home = await mkdtemp(join(directory, "home-"));
    await writeFile(join(home, "codex.cmd"), "fixture");
    const result = run("inventory", { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, SystemRoot: "C:\\Windows", CAIRN_INSTALLED_AGENT: "claude", CAIRN_ONE_COMPUTER_ACCOUNT: account, ...product, ...proof });
    const codexSteps = result.stdout.split("\n").filter(line => line.startsWith("Fixture: "));
    if (failure) {
      assert.equal(result.status, 1);
      assert.match(result.stderr, failure);
      assert.deepEqual(codexSteps, []);
      continue;
    }
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, account ? /^Later steps use: claude$/mu : /^Later steps use: both agents$/mu);
    assert.deepEqual(codexSteps, account ? ["Fixture: npm uninstall --global --prefix C:\\guest\\npm @openai/codex"] : [`Fixture: codex install ${MANAGED_CODEX_VERSION}`, "Fixture: codex login"]);
    assert.deepEqual((await readdir(home)).filter(name => name === ".codex" || name === "codex.cmd").sort(), account ? [] : [".codex", "codex.cmd"]);
    assert.match(await readFile(join(home, ".claude", "settings.json"), "utf8"), /ANTHROPIC_BASE_URL/u);
  }
});

void test("a Windows step given another account than the run started with ends red and names both, and cleanup still runs by the first", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  for (const [chosen, given, message, agents] of [["claude", "", "no account, but this run started with the account claude", "claude"],
    ["claude", "codex", "the account codex, but this run started with the account claude", "claude"],
    ["", "claude", "the account claude, but this run started with no account", "both agents"]] as const) {
    const home = await mkdtemp(join(directory, "home-")), statePath = join(windowsHarnessDirectory(home, "1-1"), "state.json");
    await writeFile(join(home, "codex.cmd"), "fixture");
    const step = (stage: string, account: string) => run(stage, { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, SystemRoot: "C:\\Windows", ...product,
      CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1", CAIRN_ONE_COMPUTER_ACCOUNT: account });
    const state = async () => JSON.parse(await readFile(statePath, "utf8")) as { outcomes: Record<string, string> };
    assert.equal(step("inventory", chosen).status, 0);
    const refused = step("save", given);
    assert.equal(refused.status, 1);
    assert.ok(refused.stderr.includes(`Windows save has ${message}`), refused.stderr);
    assert.equal((await state()).outcomes.save, undefined);
    await writeFile(statePath, JSON.stringify({ ...await state(), started: true }));
    await mkdir(join(home, "Cairn", "bin"), { recursive: true });
    await writeFile(join(home, "Cairn", "bin", "cairn.cmd"), "fixture launcher");
    const cleaned = step("uninstall", given);
    assert.equal(cleaned.status, 1);
    assert.ok(cleaned.stderr.includes(`Windows uninstall has ${message}`), cleaned.stderr);
    assert.equal((await state()).outcomes.uninstall, "success");
    assert.match(cleaned.stdout, new RegExp(`^Later steps use: ${agents}$`, "mu"));
  }
});

void test("a one-computer run leaves no GitHub sign-in in the Windows guest or in what it saves, and stops when gh or git finds one or can't say", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  for (const [account, answer, refusal] of [["claude", "", undefined], ["", "", /GitHub login at the start: yes/u], ["claude", "keyring", /The guest still has a GitHub sign-in/u],
    ["claude", "gh-missing", /GitHub CLI doesn't run in the guest/u], ["claude", "gh-broken", /GitHub CLI didn't say whether the guest is signed in; it ended with 4/u],
    ["claude", "gh-killed", /GitHub CLI didn't say whether the guest is signed in; it ended with a signal/u], ["claude", "git", /Git in the guest still has a GitHub sign-in/u],
    ["claude", "git-broken", /Git didn't say whether the guest is signed in; it ended with 128/u], ["claude", "netrc", /The guest has a _netrc/u]] as const) {
    const home = await mkdtemp(join(directory, "home-")), saved = join(home, ".config", "gh", "hosts.yml"), forLanes = join(home, "AppData", "GitHub CLI", "hosts.yml");
    for (const file of [saved, forLanes]) { await mkdir(dirname(file), { recursive: true }); await writeFile(file, "oauth_token: fixture"); }
    await writeFile(join(home, "codex.cmd"), "fixture");
    if (answer === "netrc") await writeFile(join(home, "_netrc"), "fixture");
    const step = (stage: string) => run(stage, { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, SystemRoot: "C:\\Windows", FIXTURE_GITHUB: answer, ...product,
      XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData"),
      CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1", CAIRN_ONE_COMPUTER_ACCOUNT: account });
    const inventory = step("inventory");
    assert.equal(inventory.status, refusal ? 1 : 0, inventory.stderr);
    assert.doesNotMatch(inventory.stdout + inventory.stderr, /fixture-token/u);
    assert.deepEqual([saved, forLanes].map(file => existsSync(file)), account ? [false, false] : [true, true]);
    if (refusal) { assert.match(inventory.stderr, refusal); continue; }
    const kept = step("save");
    assert.equal(kept.status, 0, kept.stderr);
    const { signIns } = JSON.parse(await readFile(join(windowsHarnessDirectory(home, "1-1"), "state.json"), "utf8")) as { signIns: unknown[] };
    assert.deepEqual(signIns, []);
  }
});

const job = { GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", CAIRN_INSTALL_BUILD: "a".repeat(40) };

void test("the Windows driver's one-computer stage reads as not tested in the summary and in the results job, and exists only in a one-computer run", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  for (const account of ["claude", ""]) {
    const home = await mkdtemp(join(directory, "home-")), summary = join(home, "summary"), output = join(home, "output");
    await writeFile(join(home, "codex.cmd"), "fixture");
    const step = (stage: string) => run(stage, { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, SystemRoot: "C:\\Windows", GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output, ...product,
      CAIRN_WINDOWS_GUEST_INSTANCE: "host/guest", CAIRN_WINDOWS_GUEST_RESET_ATTEMPT: "1-1", CAIRN_ONE_COMPUTER_ACCOUNT: account, CAIRN_INSTALL_BUILD: job.CAIRN_INSTALL_BUILD });
    assert.equal(step("inventory").status, 0);
    const day = step("one-computer");
    assert.equal(day.status, account ? 0 : 1, day.stderr);
    const summarized = step("summary");
    assert.equal(summarized.status, 0, summarized.stderr);
    const system = /^one_computer=(.+)$/mu.exec(await readFile(output, "utf8"))?.[1];
    if (!account) {
      assert.match(day.stderr, /Unknown Windows install stage: one-computer/u);
      assert.equal(system, undefined);
      continue;
    }
    assert.match(await readFile(summary, "utf8"), /^\| one-computer \| page opened: not tested; .*; ledger answer: not built yet \|$/mu);
    const { passed, summary: result } = oneComputerResults({ ...job, CAIRN_ONE_COMPUTER_ACCOUNT: account, WINDOWS_SYSTEM: system, WINDOWS_JOB: "success" });
    assert.equal(passed, false);
    assert.match(result, /^claude, windows, setup: not tested$/mu);
    assert.match(result, /^claude, windows, page opened: not tested$/mu);
    assert.match(result, /^claude, windows, ledger answer: not built yet$/mu);
  }
});

void test("the day is one list of nine steps, and typing the key, review, board and ledger answer are not built yet", () => {
  assert.deepEqual(dayParts().map(({ part, outcome }) => [part, outcome]), [["page opened", "not tested"], ["GitHub key entered in Settings", "not built yet"], ["GitHub key saved", "not tested"],
    ["agent started on the page", "not tested"], ["file changed and committed", "not tested"], ["pull request opened", "not tested"],
    ["review", "not built yet"], ["board", "not built yet"], ["ledger answer", "not built yet"]]);
});

void test("the headline names every step that isn't passed, a failed one and an unbuilt one alike", () => {
  const stages = ["setup", "agent started and stopped", "agent started by command", "agent answered in the browser"].map(part => ({ part, outcome: "passed" as const }));
  const day = dayParts().map(part => part.outcome === "not built yet" ? part : { ...part, outcome: part.part === "pull request opened" ? "failed" as const : "passed" as const });
  const system = (platform: SystemResult["platform"]) => JSON.stringify({ account: "claude", platform, run: job.GITHUB_RUN_ID, attempt: job.GITHUB_RUN_ATTEMPT,
    build: job.CAIRN_INSTALL_BUILD, parts: [...stages, ...day] } satisfies SystemResult);
  const { passed, summary } = oneComputerResults({ ...job, CAIRN_ONE_COMPUTER_ACCOUNT: "claude", MACOS_JOB: "failure", WINDOWS_JOB: "failure", MACOS_SYSTEM: system("macos"), WINDOWS_SYSTEM: system("windows") });
  assert.equal(passed, false);
  const open = ["macos", "windows"].flatMap(platform => ["GitHub key entered in Settings", "pull request opened", "review", "board", "ledger answer"].map(part => `${platform} ${part}`));
  assert.equal(summary.split("\n")[0], `One computer, account claude: failed. Not passed: ${open.join(", ")}`);
});

void test("the one-computer result passes only when every part of both systems passed, and names each one that didn't", async context => {
  const names = ["setup", "agent started and stopped", "agent started by command", "agent answered in the browser", ...dayParts().map(({ part }) => part)];
  const passed = names.map(part => ({ part, outcome: "passed" as const })), change = (part: Part) => passed.map(other => other.part === part.part ? part : other);
  const system = (platform: SystemResult["platform"], other: Partial<SystemResult> = {}) => JSON.stringify({ account: "claude", platform, run: job.GITHUB_RUN_ID, attempt: job.GITHUB_RUN_ATTEMPT,
    build: job.CAIRN_INSTALL_BUILD, parts: passed, ...other } satisfies SystemResult);
  const both = { ...job, CAIRN_ONE_COMPUTER_ACCOUNT: "claude", MACOS_JOB: "success", WINDOWS_JOB: "success", MACOS_SYSTEM: system("macos"), WINDOWS_SYSTEM: system("windows") };
  assert.deepEqual(oneComputerResults(both), { passed: true, summary: `One computer, account claude: passed\n${["macos", "windows"].flatMap(platform => names.map(part => `claude, ${platform}, ${part}: passed\n`)).join("")}` });
  const missing = "claude, windows: not tested (no result, job success)";
  for (const [different, outcome, line, open] of [
    [{ WINDOWS_SYSTEM: system("windows", { parts: change({ part: "review", outcome: "not built yet" }) }) }, "not tested", "claude, windows, review: not built yet", "windows review"],
    [{ WINDOWS_SYSTEM: system("windows", { parts: change({ part: "setup", outcome: "failed" }) }) }, "failed", "claude, windows, setup: failed", "windows setup"],
    [{ WINDOWS_SYSTEM: system("windows", { parts: passed.slice(0, -1) }) }, "not tested", "claude, windows, ledger answer: not tested (no result)", "windows ledger answer"],
    [{ WINDOWS_SYSTEM: system("windows", { parts: [...passed, { part: "a new step", outcome: "passed" }] }) }, "failed", "Unknown step for windows: a new step", ""],
    [{ WINDOWS_SYSTEM: "" }, "not tested", missing, "windows"],
    [{ WINDOWS_SYSTEM: "{torn" }, "not tested", missing, "windows"],
    [{ WINDOWS_SYSTEM: system("macos") }, "not tested", missing, "windows"],
    [{ WINDOWS_SYSTEM: system("windows", { run: "2" }) }, "not tested", missing, "windows"],
    [{ WINDOWS_SYSTEM: system("windows", { parts: [] }) }, "not tested", missing, "windows"],
    [{ WINDOWS_SYSTEM: undefined, WINDOWS_JOB: "failure" }, "failed", "claude, windows: failed (no result, job failure)", "windows"],
    [{ WINDOWS_JOB: "failure" }, "failed", "claude, windows, the whole job: failed (failure)", "windows the whole job"],
    [{ WINDOWS_SYSTEM: system("windows", { account: "codex" }) }, "failed", "The results job for windows has the account claude, but this run started with the account codex", ""],
    [{ CAIRN_ONE_COMPUTER_ACCOUNT: "gemini", MACOS_SYSTEM: "", WINDOWS_SYSTEM: "" }, "not tested", "gemini, macos: not tested (no steps for this account yet)\ngemini, windows: not tested (no steps for this account yet)", "macos, windows"],
    [{ GITHUB_RUN_ATTEMPT: "2", MACOS_SYSTEM: system("macos", { attempt: "2" }), WINDOWS_SYSTEM: system("windows", { attempt: "2" }) }, "failed", "Partial rerun refused", ""],
  ] as const) {
    const env = { ...both, ...different }, { passed, summary } = oneComputerResults(env);
    assert.equal(passed, false, line);
    assert.equal(summary.split("\n")[0], `One computer, account ${env.CAIRN_ONE_COMPUTER_ACCOUNT}: ${outcome}${open && `. Not passed: ${open}`}`, line);
    assert.ok(summary.includes(`${line}\n`), summary);
  }
  const silent = oneComputerResults({ ...both, WINDOWS_SYSTEM: "" }).summary;
  for (const { part, outcome, detail } of dayParts("no result")) assert.ok(silent.includes(`\nclaude, windows, ${part}: ${outcome} (${detail})\n`) || detail === undefined && silent.includes(`\nclaude, windows, ${part}: ${outcome}\n`), silent);
  assert.throws(() => oneComputerResults({ ...both, CAIRN_ONE_COMPUTER_ACCOUNT: "" }), /missing CAIRN_ONE_COMPUTER_ACCOUNT/u);
  const directory = await mkdtemp(join(tmpdir(), "one-computer-exit-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  for (const [macos, code] of [["success", 0], ["failure", 1]] as const) {
    const script = fileURLToPath(new URL("../../../ci/one-computer-result.mts", import.meta.url));
    const result = spawnSync(process.execPath, [script], { encoding: "utf8", windowsHide: true, env: { PATH: process.env.PATH, ...both, MACOS_JOB: macos, GITHUB_STEP_SUMMARY: join(directory, "summary") } });
    assert.equal(result.status, code, result.stderr);
  }
  assert.match(await readFile(join(directory, "summary"), "utf8"), /: passed\n[^]*: failed\. Not passed: macos the whole job\n/u);
});
