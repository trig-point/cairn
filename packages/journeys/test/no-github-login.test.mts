import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { gitHubLoginProblems, requireNoGitHubLogin } from "../support/no-github-login.mts";
import { fakeWindowsMachine } from "./support/windows-machine.fixture.mts";

const signedOut = { code: 1, output: "You are not logged into any GitHub hosts. To log in, run: gh auth login" };

void test("only gh's own \"not logged in\" without a saved file counts as no GitHub login", async context => {
  const directory = await mkdtemp(join(tmpdir(), "github-login-")), hosts = join(directory, "gh", "hosts.yml"), summary = join(directory, "summary");
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY };
  context.after(async () => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(directory, { recursive: true, force: true });
  });
  Object.assign(process.env, { GH_TOKEN: "job-token", GITHUB_STEP_SUMMARY: summary });
  await mkdir(dirname(hosts));
  for (const [file, answer, expected] of [
    [false, signedOut, "no"], [true, signedOut, "yes"], [false, { code: 0, output: "Logged in as example" }, "yes"],
    [false, { code: 127, output: "command not found: gh" }, "not tested (gh auth status ended with 127)"],
    [false, { code: "none", output: "" }, "not tested (gh auth status ended with none)"],
  ] as const) {
    await rm(hosts, { force: true });
    if (file) await writeFile(hosts, "");
    const said: string[] = [];
    const check = requireNoGitHubLogin("at the end", hosts, { say: line => { said.push(line); }, ask: environment => {
      assert.deepEqual([environment.GH_TOKEN, environment.GH_CONFIG_DIR], [undefined, dirname(hosts)]);
      return Promise.resolve(answer);
    } });
    if (expected === "no") await check; else await assert.rejects(check, { message: `GitHub login at the end: ${expected}` });
    assert.deepEqual(said, [`GitHub login at the end: ${expected}`]);
    assert.equal((await readFile(summary, "utf8")).split("\n").at(-2), said[0]);
  }
});

void test("a guest that answers yes, or doesn't answer, is a problem", () => {
  const start = "GitHub login at the start: no", end = "GitHub login at the end: no";
  assert.deepEqual(gitHubLoginProblems(["Planted before install", start, end]), []);
  assert.deepEqual(gitHubLoginProblems([start]), ["GitHub login at the end: not reported"]);
  assert.deepEqual(gitHubLoginProblems(["GitHub login at the start: yes", end]), ["GitHub login at the start: yes"]);
  assert.deepEqual(gitHubLoginProblems([], ["at the end"]), ["GitHub login at the end: not reported"]);
  assert.deepEqual(gitHubLoginProblems(["GitHub login at the start: yes"], []), ["GitHub login at the start: yes"]);
});

void test("the Windows host's first and last stage end red when the guest holds a GitHub login", async context => {
  const { directory, run } = await fakeWindowsMachine(context);
  for (const login of ["", "1"]) {
    const home = await mkdtemp(join(directory, "home-")), settings = { FIXTURE_HOME: home, LOCALAPPDATA: home, RUNNER_TEMP: home, APPDATA: home };
    await writeFile(join(home, "codex.cmd"), "fixture");
    const refused = run("inventory", { ...settings, FIXTURE_GITHUB_LOGIN: login });
    assert.equal(refused.status, login ? 1 : 0, refused.stderr);
    assert.match(refused.stdout, login ? /^GitHub login at the start: yes$/mu : /^GitHub login at the start: no$/mu);
    if (login) assert.equal(run("inventory", settings).status, 0);
    const verified = run("verify", { ...settings, FIXTURE_GITHUB_LOGIN: login });
    assert.equal(verified.status, login ? 1 : 0, verified.stderr);
    assert.match(verified.stdout, login ? /^GitHub login at the end: yes$/mu : /^GitHub login at the end: no$/mu);
  }
});

void test("the Windows member's start and end are red, never \"not tested\", when the guest holds a GitHub login or can't say", async context => {
  const { directory, run } = await fakeWindowsMachine(context, "install-windows-member.mts");
  const output = join(directory, "output"), control = join(directory, "cairn-windows-member-1-1");
  for (const [login, answer] of [["1", "yes"], ["no gh", "not tested (gh auth status ended with 1)"], ["", "no"]] as const) {
    await writeFile(output, "");
    const started = run("preflight", { APPDATA: directory, FIXTURE_GITHUB_LOGIN: login });
    assert.equal(started.status, answer === "no" ? 0 : 1, started.stderr);
    assert.ok(started.stdout.split("\n").includes(`GitHub login at the start: ${answer}`), started.stdout);
    // Only the guest without a login gets as far as the readiness check, which misses its inputs here.
    assert.equal(await readFile(output, "utf8"), answer === "no" ? "not_tested=true\n" : "");
  }
  await mkdir(control);
  await writeFile(join(control, "exit-code"), "0");
  for (const [line, status] of [["GitHub login at the end: no", 0], ["GitHub login at the end: yes", 1], ["", 1]] as const) {
    await writeFile(join(control, "summary.md"), `Windows member\r\n${line}\r\n`);
    assert.equal(run("finish", { CAIRN_PRODUCT_PAIR: "true" }).status, status, line);
  }
  await writeFile(join(control, "exit-code"), "1");
  await writeFile(join(control, "summary.md"), "GitHub login at the end: yes\r\n");
  const failed = run("finish", { CAIRN_PRODUCT_PAIR: "true" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /install or cleanup failed.*GitHub login at the end: yes/u);
});
