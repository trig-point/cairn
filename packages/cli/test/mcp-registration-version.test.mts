import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loginShellAgent } from "../../../test-support/agent-cli.mts";
import type { OwnedCorpusDefinition } from "../src/corpus-launch.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { fakeClaudeFixture, type FakeClaudeStep } from "./support/fake-claude-fixture.mts";

import { claudeWriter } from "../src/mcp-registration.ts";
import { createSetupCommandRunner } from "../src/setup-command-runner.ts";
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS, skip: process.platform === "win32" ? "The fake claude is a shebang script, which Windows cannot execute as an extensionless file" : false };
const definition: OwnedCorpusDefinition = { version: 1, scope: "user", name: "cairn-corpus", namespace: "/fixture/namespace",
  namespaceId: "fixture", installIdentity: "fixture", environmentRevision: "fixture", launchDigest: "fixture", pinDigest: "fixture",
  environment: {}, prefix: [], registration: { command: "/fixture/mux", args: [], env: {} } };

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "cai2930-"));
  const fake = await fakeClaudeFixture(home, true);
  const executable = join(home, "claude");
  await symlink(fake.executable, executable);
  const environment = { HOME: home, CLAUDE_CONFIG_DIR: join(home, "isolated") };
  const plan = (version: FakeClaudeStep, response: FakeClaudeStep = { acknowledged: true }) => fake.plan(version, response);
  return { ...fake, home, executable, environment, plan, cleanup: () => rm(home, { recursive: true, force: true }) };
}

void test("registration resolves Claude with the shared login-shell resolver and resets after absence", options, async context => {
  const home = await mkdtemp(join(tmpdir(), "registration-agent-cli-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const { executable, environment } = await loginShellAgent(home, "claude", `console.log(process.argv[2] === "--version"
    ? "2.1.331 (Claude Code)" : "Added stdio MCP server cairn-corpus to user config");`);
  const parked = `${executable}.parked`;
  await rename(executable, parked);
  await assert.rejects(claudeWriter(environment), /Claude executable missing; use PATH or --claude-executable/u);
  await rename(parked, executable);
  const writer = await claudeWriter(environment);
  assert.equal(await writer("add", definition), "ok");
});

void test("writes require the exact operation acknowledgement and empty stderr", options, async () => {
  const sample = await fixture();
  const added = "Added stdio MCP server cairn-corpus to user config\n";
  const removed = `Removed MCP server cairn-corpus from user config\nFile modified: ${sample.environment.CLAUDE_CONFIG_DIR}/.claude.json\n`;
  try {
    for (const operation of ["add", "remove"] as const) {
      const expected = operation === "add" ? added : removed;
      for (const response of [
        { stdout: expected, stderr: "" },
        { stdout: "", stderr: "" },
        { stdout: "Notice: registration skipped\n", stderr: "" },
        { stdout: operation === "add" ? removed : added, stderr: "" },
        { stdout: `${expected}extra\n`, stderr: "" },
        { stdout: `${expected}\n`, stderr: "" },
        { stdout: expected, stderr: "warning\n" },
        { stdout: expected, stderr: "\n" },
        { stdout: removed.replace(sample.environment.CLAUDE_CONFIG_DIR, "/different"), stderr: "" },
      ]) {
        await sample.plan({ stdout: "2.1.331 (Claude Code)" }, response);
        const writer = await claudeWriter(sample.environment, sample.executable);
        assert.equal(await writer(operation, definition), response.stdout === expected && response.stderr === "" ? "ok" : "unknown");
      }
    }
    await sample.plan({ stdout: "2.1.331 (Claude Code)" }, {
      stdout: `Removed MCP server cairn-corpus from user config\nFile modified: ${sample.home}/.claude.json\n`, stderr: "" });
    const writer = await claudeWriter({ HOME: sample.home }, sample.executable);
    assert.equal(await writer("remove", definition), "ok");
  } finally { await sample.cleanup(); }
});

void test("old, empty, malformed and failed version probes refuse before any registration write", options, async () => {
  const sample = await fixture();
  try {
    for (const [probe, found] of [
      [{ stdout: "2.1.329 (Claude Code)" }, "2.1.329"],
      [{ stdout: "2.0.999 (Claude Code)" }, "2.0.999"],
      [{ stdout: "1.9.999 (Claude Code)" }, "1.9.999"],
      [{ stdout: "" }, "unknown"],
      [{ stdout: "2.1.331-beta (Claude Code)" }, "unknown"],
      [{ stdout: "2.1.331 (Other Client)" }, "unknown"],
      [{ stdout: "2.1.331 (Claude Code)\nextra" }, "unknown"],
      [{ stdout: "2.1.331 (Claude Code)", stderr: "warning" }, "2.1.331"],
      [{ stdout: "2.1.331 (Claude Code)", exit: 1 }, "2.1.331"],
    ] as const) {
      await sample.plan(probe);
      await assert.rejects(claudeWriter(sample.environment, sample.executable),
        { message: `Claude Code ${found} found; requires clean version output >= 2.1.330` });
      assert.deepEqual((await sample.calls()).map(call => call.args), [["--version"]]);
    }
    await assert.rejects(claudeWriter(sample.environment, "claude"), /executable must be absolute/u);
  } finally { await sample.cleanup(); }
});

void test("the stand-in Claude stops with one line and writes nothing without a plan, and never records a variable's value", options, async context => {
  const sample = await fixture();
  const folder = process.cwd();
  try {
    const [home, elsewhere] = [join(sample.home, "own-home"), join(sample.home, "elsewhere")];
    for (const path of [home, elsewhere]) await mkdir(path);
    // A plan beside the caller must not count when the home folder is empty.
    await writeFile(join(elsewhere, "fake-plan.json"), "[]");
    process.chdir(elsewhere);
    const start = (HOME: string) => createSetupCommandRunner({ platform: process.platform, architecture: process.arch, signal: context.signal,
      environment: { HOME, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } })(sample.executable, ["--version"]);
    const refused = { exitCode: 96, stdout: "", stderr: "No plan: this program runs only inside its tests.\n" };
    const answer = async (HOME: string) => { const { exitCode, stdout, stderr } = await start(HOME); return { exitCode, stdout, stderr }; };
    assert.deepEqual(await answer(home), refused);
    assert.deepEqual(await readdir(home), []);
    assert.deepEqual(await answer(""), refused);
    assert.deepEqual(await readdir(elsewhere), ["fake-plan.json"]);
    for (const text of ["", "{", "{}"]) {
      await writeFile(join(home, "fake-plan.json"), text);
      assert.deepEqual(await answer(home), refused);
      assert.deepEqual(await readdir(home), ["fake-plan.json"]);
    }
    await writeFile(join(home, "fake-plan.json"), "[]");
    assert.equal((await start(home)).exitCode, 98);
    const recorded = await readFile(join(home, "fake-claude.jsonl"), "utf8");
    assert.match(recorded, /"HOME"/u);
    assert.ok(!recorded.includes(home));
  } finally { process.chdir(folder); await sample.cleanup(); }
});
