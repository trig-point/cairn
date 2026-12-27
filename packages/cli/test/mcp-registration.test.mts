import { ABSENT_DOCKER } from "./support/fake-docker.mts";
import assert from "node:assert/strict";
import { writeFile, lstat, mkdir, readFile, readdir, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { launchFixture } from "./support/corpus-launch-fixture.mts";
import { fakeClaudeFixture, type FakeClaudeStep as Step } from "./support/fake-claude-fixture.mts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { memberHandoffPath } from "../src/member-handoff-guard.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { claudeWriter, registerClaudeCorpus } from "../src/mcp-registration.ts";
import { readRegistrationRecord, saveRegistrationRecord, type RegistrationRecord, type RegistrationStage } from "../src/mcp-registration-record.ts";
const muxRuntime = await import("../src/mcp-mux-runtime.ts");
mock.module("../src/mcp-mux-runtime.ts", { namedExports: { ...muxRuntime, preparePinnedMux: () => Promise.resolve("/fixture/mux"), verifyPinnedMux: (context: import("../src/mcp-mux-runtime.ts").MuxContext) => { muxRuntime.pinnedMuxPath(context); return Promise.resolve("/fixture/mux"); } } });
mock.module("../src/node-version.ts", { namedExports: { probeNodeVersion: () => Promise.resolve(process.version) } });
const { deriveCorpusLaunch } = await import("../src/corpus-launch.ts");
const { runMcpCommand } = await import("../src/mcp-command.ts");
let roleOutcome: import("../src/install-types.ts").InstallOutcome;
type Finish = NonNullable<Parameters<typeof import("../src/install-member.ts").runMemberInstall>[2]>;
const roleInstaller = async (context: import("../src/install-types.ts").InstallContext, finish?: Finish) => {
  const { lockPath } = resolveHostInstallPaths(context.environment, "");
  const held = await tryTakeRunLock(lockPath);
  assert.equal(held.kind, "held");
  try { return await (finish ? finish(roleOutcome, held.lock) : roleOutcome); }
  finally { held.lock.release(); }
};
mock.module("../src/install-host.ts", { namedExports: { runHostInstall: (_request: unknown, context: Parameters<typeof roleInstaller>[0], _stage: unknown, finish?: Finish) => roleInstaller(context, finish) } });
mock.module("../src/install-member.ts", { namedExports: { resolveMemberContext: () => assert.fail("a registration case plans no take-over"), runMemberInstall: (_request: unknown, context: Parameters<typeof roleInstaller>[0], finish?: Finish) => roleInstaller(context, finish) } });
const { runInstall } = await import("../src/install.ts");
const { installCommandResult } = await import("../src/install-command-result.ts");
const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const version = { stdout: "2.1.330 (Claude Code)\n" };
const ok = { acknowledged: true };
const duplicate = { exit: 1, stderr: "MCP server cairn-corpus already exists in user config\n" };
const absent = { exit: 1, stderr: 'No MCP server named "cairn-corpus" in user scope\n' };
const failure = { exit: 1, stderr: "redacted fixture failure\n" };
function commandRefusal(scenario: string): RegExp {
  if (scenario === "publisher") return /^Registration could not be saved: missing \/.+\/aidb-corpus\/config\.json$/mu;
  if (scenario === "duplicate") return /ownership is missing/u;
  if (scenario === "version") return /requires clean version output >=/u;
  return /install-running/u;
}
void test("R1 command wiring saves registration and refuses duplicate, version, lock and missing-file failures", { ...options, skip: process.platform === "win32" ? "CAI-3019: fake-Claude executable requires POSIX shebang support" : false }, async () => {
  for (const scenario of ["success", "duplicate", "version", "lock", "publisher"] as const) {
    const sample = await fixture();
    const output: string[] = [];
    const progress: string[] = [];
    const context = { environment: { ...sample.inputs.environment, CLAUDE_CONFIG_DIR: sample.prior.claudeTarget }, platform: "darwin" as const,
      architecture: "arm64", progress: { isTerminal: false, write: (text: string) => { progress.push(text); } },
      progressClock: { now: () => { throw new Error("redirected clock"); }, schedule: () => { throw new Error("redirected timer"); } },
      print: (line: string) => output.push(line), warn: (line: string) => output.push(line) };
    let lock: Awaited<ReturnType<typeof muxRuntime.takeMuxInstallLock>> | undefined;
    try {
      await sample.plan(scenario === "duplicate" ? duplicate : ok);
      if (scenario === "version") await writeFile(join(sample.home, "fake-plan.json"), JSON.stringify([{ stdout: "wrong version" }]));
      if (scenario === "lock") lock = await muxRuntime.takeMuxInstallLock(context);
      if (scenario === "publisher") await rm(sample.paths.publisherConfigPath);
      assert.equal(await runMcpCommand(["install", "--claude-executable", sample.executable], context), scenario === "success" ? 0 : 1);
      assert.equal(output.includes("Registration saved"), scenario === "success");
      assert.deepEqual((await sample.calls()).map(call => call.args.slice(0, 2)), scenario === "success" || scenario === "duplicate"
        ? [["--version"], ["mcp", "add-json"]] : scenario === "lock" ? [] : [["--version"]]);
      if (scenario === "success") {
        assert.equal((await readRegistrationRecord(sample.path))?.owned?.claudeTarget, sample.prior.claudeTarget);
        assert.deepEqual(progress, ["Acquiring MCP install lock", "Checking Claude registration command", "Reading installed corpus", "Preparing MCP mux", "Checking corpus launch", "Saving Claude registration"]
          .flatMap(label => [`cairn: ${label}\n`, `cairn: ${label}: done\n`]));
      }
      else assert.match(output.join("\n"), commandRefusal(scenario));
    } finally { lock?.release(); await sample.cleanup(); }
  }
});
void test("an update renews the registration it owns on an older Claude Code, and a first registration needs the newer one", { ...options, skip: process.platform === "win32" }, async () => {
  const sample = await fixture();
  const output: string[] = [];
  const context = { ...sample.inputs, environment: { ...sample.inputs.environment, CLAUDE_CONFIG_DIR: sample.prior.claudeTarget }, print: (line: string) => output.push(line), warn: (line: string) => output.push(line) };
  const install = () => runMcpCommand(["install", "--claude-executable", sample.executable], context);
  try {
    await sample.older("2.1.302", ok);
    assert.equal(await install(), 1);
    assert.match(output.join("\n"), /Claude Code 2\.1\.302 found; requires clean version output >= 2\.1\.330/u);
    await saveRegistrationRecord(sample.path, { version: 1, owned: sample.proposed });
    await sample.older("2.1.302", ok, ok);
    assert.equal(await install(), 0, output.join("\n"));
    assert.deepEqual((await sample.calls()).map(call => call.args.slice(0, 2)), [["--version"], ["mcp", "remove"], ["mcp", "add-json"]]);
    assert.notEqual((await readRegistrationRecord(sample.path))?.owned?.launchDigest, sample.proposed.launchDigest);
  } finally { await sample.cleanup(); }
});
void test("MCP prepare, reset and install refuse a pending handoff and release the lock", { ...options, skip: process.platform === "win32" }, async () => {
  const sample = await fixture();
  const output: string[] = [];
  const context = { ...sample.inputs, print: (line: string) => output.push(line), warn: (line: string) => output.push(line) };
  try {
    await sample.plan(ok);
    await writeFile(memberHandoffPath(context.environment), "{}");
    for (const args of [["prepare"], ["reset"], ["install", "--claude-executable", sample.executable]]) {
      assert.equal(await runMcpCommand(args, context), 1);
      assert.equal(output.at(-1), "Recover the connector handoff first.");
      const available = await tryTakeRunLock(sample.paths.lockPath);
      assert.equal(available.kind, "held");
      available.lock.release();
    }
    assert.deepEqual(await sample.calls(), []);
  } finally { await sample.cleanup(); }
});

void test("MCP registration refuses a borrowed lock opened through a symlink", { ...options, skip: process.platform === "win32" }, async () => {
  const sample = await fixture();
  const output: string[] = [];
  const context = { ...sample.inputs, print: (line: string) => output.push(line), warn: (line: string) => output.push(line) };
  try {
    await sample.plan(ok);
    const target = join(dirname(sample.paths.lockPath), "fixture-lock.db");
    await writeFile(target, "");
    await symlink(target, sample.paths.lockPath);
    const borrowed = await tryTakeRunLock(sample.paths.lockPath);
    assert.equal(borrowed.kind, "held");
    try {
      assert.equal(await runMcpCommand(["install", "--claude-executable", sample.executable], { ...context, publicationLock: borrowed.lock }), 1);
      assert.match(output.at(-1)!, /target-symlink/u);
      assert.deepEqual(await sample.calls(), []);
      assert.equal((await tryTakeRunLock(sample.paths.lockPath)).kind, "busy");
    } finally { borrowed.lock.release(); }
  } finally { await sample.cleanup(); }
});

async function fixture() {
  const base = await launchFixture();
  const inputs = { ...base.inputs, platform: "darwin" as const, architecture: "arm64" };
  const path = join(base.paths.cairnState, "mcp-registration.json");
  const fake = await fakeClaudeFixture(base.home);
  const prior = { ...await deriveCorpusLaunch(inputs), claudeTarget: join(base.home, "isolated") };
  const proposed = { ...await deriveCorpusLaunch({ ...inputs, disableDense: "1" }), claudeTarget: prior.claudeTarget };
  const plan = (...steps: Step[]) => fake.plan(version, ...steps);
  const older = (found: string, ...steps: Step[]) => fake.plan({ stdout: `${found} (Claude Code)\n` }, ...steps);
  const writer = (directory = join(base.home, "isolated")) => claudeWriter({ HOME: base.home, CLAUDE_CONFIG_DIR: directory, ...{ NODE_OPTIONS: "poison", ANTHROPIC_API_KEY: "poison" } }, fake.executable);
  return { ...base, ...fake, inputs, path, prior, proposed, plan, older, writer };
}
void test("R1 launch refusal preserves the endpoint, byte count and limit", { ...options, skip: process.platform === "win32" ? "CAI-3019: fake-Claude executable requires POSIX shebang support" : false }, async () => {
  const sample = await launchFixture(40);
  const output: string[] = [];
  try {
    const fake = await fakeClaudeFixture(sample.home);
    await fake.plan(version);
    assert.equal(await runMcpCommand(["install", "--claude-executable", fake.executable], {
      environment: sample.inputs.environment, platform: "darwin", architecture: "arm64", print: line => output.push(line), warn: line => output.push(line) }), 1);
    assert.ok(output.includes("Corpus owner socket needs 118 bytes (limit 103)"));
    assert.deepEqual((await fake.calls()).map(call => call.args), [["--version"]]);
  } finally { await sample.cleanup(); }
});
void test("M1 fresh, managed, unmanaged, adoption and exact write argv", { ...options, skip: process.platform === "win32" ? "CAI-3019: fake-Claude executable requires POSIX shebang support" : false }, async () => {
  const sample = await fixture();
  try {
    await sample.plan(ok);
    await registerClaudeCorpus(sample.path, undefined, sample.prior, false, await sample.writer());
    const owned = await readRegistrationRecord(sample.path);
    assert.deepEqual(owned, { version: 1, owned: sample.prior });
    assert.equal((await lstat(sample.path)).mode & 0o777, 0o600);
    const calls = await sample.calls();
    assert.deepEqual(calls.map(call => call.args), [["--version"], ["mcp", "add-json", "--scope", "user", "cairn-corpus", JSON.stringify(sample.prior.registration)]]);
    assert.deepEqual(Object.keys(calls[0]!.environment).sort(), ["CLAUDE_CONFIG_DIR", "HOME", "LANG", "LC_ALL", "PATH", ...(process.platform === "darwin" ? ["__CF_USER_TEXT_ENCODING"] : [])].sort());
    for (const [record, adopt, steps, operations] of [
      [owned, false, [ok, ok], ["remove", "add-json"]],
      [undefined, false, [duplicate], ["add-json"]],
      [undefined, true, [duplicate, ok, ok], ["add-json", "remove", "add-json"]],
    ] as const) {
      await sample.plan(...steps);
      const attempt = registerClaudeCorpus(sample.path, structuredClone(record), sample.proposed, adopt, await sample.writer());
      if (record === undefined && !adopt) {
        await assert.rejects(attempt, /ownership is missing/u);
        assert.equal((await readRegistrationRecord(sample.path))?.owned, undefined);
      } else await attempt;
      assert.deepEqual((await sample.calls()).slice(1).map(call => call.args[1]), operations);
    }
  } finally { await sample.cleanup(); }
});
void test("M2 real record save persists bytes and preserves filesystem failures", options, async () => { const sample = await fixture(); try {
    const record = interruptedRecord("prepared", false, sample); await saveRegistrationRecord(sample.path, record);
    assert.equal(await readFile(sample.path, "utf8"), JSON.stringify(record));
    await assert.rejects(saveRegistrationRecord(join(sample.paths.cairnState, "missing", "record.json"), record), { code: "ENOENT" });
    const directory = join(sample.paths.cairnState, "directory-target"); await mkdir(directory);
    await assert.rejects(saveRegistrationRecord(directory, record), error => ["EPERM", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? ""));
    assert.equal((await lstat(directory)).isDirectory(), true); assert.equal(await readFile(sample.path, "utf8"), JSON.stringify(record));
    assert.deepEqual((await readdir(sample.paths.cairnState)).filter(name => name.endsWith(".tmp")), []);
  } finally { await sample.cleanup(); } });
void test("M2 independent interruption table resumes every durable stage", { ...options, skip: process.platform === "win32" ? "CAI-3019: simulates macOS registration definitions and a POSIX fake Claude launcher, which a Windows host cannot provide" : false }, async () => {
  const sample = await fixture();
  try {
    const rows: readonly [RegistrationStage, boolean, readonly Step[], readonly string[], boolean][] = [
      ["prepared", false, [ok], ["add-json"], true],
      ["prepared", true, [ok, ok], ["remove", "add-json"], true],
      ["fresh-add", false, [ok], ["add-json"], true],
      ["fresh-add", false, [duplicate], ["add-json"], false],
      ["managed-remove", true, [absent, ok], ["remove", "add-json"], true],
      ["removed", true, [ok], ["add-json"], true],
      ["desired-add", true, [duplicate, ok, ok], ["add-json", "remove", "add-json"], true],
      ["desired-ack", true, [], [], true],
      ["rollback-add", true, [duplicate, ok, ok], ["add-json", "remove", "add-json"], false],
      ["rollback-remove", true, [absent, ok], ["remove", "add-json"], false],
      ["rollback-ack", true, [], [], false],
      ["committed", true, [], [], true],
    ];
    for (const [stage, managed, steps, expected, succeeds] of rows) {
      const record = interruptedRecord(stage, managed, sample);
      await saveRegistrationRecord(sample.path, record);
      await sample.plan(...steps);
      const attempt = registerClaudeCorpus(sample.path, await readRegistrationRecord(sample.path), sample.proposed, false, await sample.writer());
      if (succeeds) await attempt; else await assert.rejects(attempt);
      assert.deepEqual((await sample.calls()).slice(1).map(call => call.args[1]), expected, stage);
      const saved = await readRegistrationRecord(sample.path);
      if (succeeds) assert.deepEqual(saved?.owned, sample.proposed, stage);
      else assert.notDeepEqual(saved?.owned, sample.proposed, stage);
    }
  } finally { await sample.cleanup(); }
});
function interruptedRecord(stage: RegistrationStage, managed: boolean, sample: Awaited<ReturnType<typeof fixture>>): RegistrationRecord {
  return { version: 1, ...(managed ? { owned: stage === "committed" ? sample.proposed : sample.prior } : {}),
        pending: { id: "11111111-1111-1111-1111-111111111111", stage, proposed: sample.proposed, adopt: false,
          ...(managed ? { prior: sample.prior } : {}), ...(["desired-ack", "committed"].includes(stage) ? { replacement: "ok" } : {}),
          ...(stage.startsWith("rollback") ? { replacement: "failed", restore: stage === "rollback-ack" ? "ok" : "unknown" } : {}) } };
}
void test("M3 failures, diagnostic drift, lost output and exact prior restore stay nonzero", { ...options, skip: process.platform === "win32" ? "CAI-3019: fake-Claude executable requires POSIX shebang support" : false }, async () => {
  const sample = await fixture();
  try {
    for (const [steps, restore] of [ [[failure], undefined], [[ok, failure, ok], "ok"], [[ok, failure, failure], "failed"],
      [[ok, failure, duplicate, failure], "failed"], [[ok, duplicate, ok, duplicate, failure], "failed"] ] as const) {
      await sample.plan(...steps);
      await assert.rejects(registerClaudeCorpus(sample.path, { version: 1, owned: sample.prior }, sample.proposed, false, await sample.writer()));
      const saved = await readRegistrationRecord(sample.path);
      assert.deepEqual(saved?.owned, sample.prior);
      assert.equal(saved?.pending?.restore ?? saved?.failure?.restore, restore);
      if (restore !== undefined) {
        const adds = (await sample.calls()).filter(call => call.args[1] === "add-json");
        assert.equal(adds.at(-1)?.args.at(-1), JSON.stringify(sample.prior.registration));
      }
    }
    for (const result of [failure, { ...duplicate, stderr: `${duplicate.stderr}extra` }, { ...duplicate, stdout: duplicate.stderr, stderr: "" }, { ...duplicate, exit: 2 }, {}]) {
      await sample.plan(result);
      await assert.rejects(registerClaudeCorpus(sample.path, undefined, sample.proposed, true, await sample.writer()));
      assert.equal((await sample.calls()).length, 2);
      assert.equal((await readRegistrationRecord(sample.path))?.owned, undefined);
    }
    await writeFile(join(sample.home, "fake-plan.json"), JSON.stringify([{ stdout: "2.1.329 (Claude Code)" }]));
    await writeFile(join(sample.home, "fake-claude.jsonl"), "");
    await assert.rejects(sample.writer(), /Claude Code 2.1.329 found; requires clean version output >= 2.1.330/u);
    assert.equal((await sample.calls()).length, 1);
  } finally { await sample.cleanup(); }
});
void test("R1 failed registration preserves written host retry and member outcomes", options, async () => {
  for (const role of ["host", "member"] as const) {
    const sample = await fixture();
    try {
      await sample.plan(failure);
      const written = { status: "written" as const, role, nodeId: "fixture", configPath: sample.paths.configPath,
        ...(role === "host" ? { notificationRetry: { operation: "application" as const, recordPath: join(sample.home, "retry.json") } } : {}) };
      roleOutcome = written;
      const outcome = await runInstall({ role, nodeId: "fixture", overwrite: false, registerClaudeCorpus: true, claudeExecutable: sample.executable },
        { docker: ABSENT_DOCKER, environment: sample.inputs.environment, platform: "darwin", architecture: "arm64", repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)), runningNodeVersion: process.version });
      assert.deepEqual(outcome, { ...written, claudeRegistrationFailed: true, failedAgents: ["claude"] });
      const result = installCommandResult(outcome);
      assert.equal(result.exitCode, role === "host" ? 3 : 4);
      assert.match(result.stderr, /Install written; Claude registration failed/u);
      if (role === "host") assert.ok(result.stderr.includes(`Retry record: ${written.notificationRetry!.recordPath}`));
    } finally { await sample.cleanup(); }
  }
});
void test("opt-in Claude registration reuses the role installer lock", { ...options, skip: process.platform === "win32" ? "CAI-3019: fake-Claude executable requires POSIX shebang support" : false }, async () => {
  const sample = await fixture();
  const output: string[] = [];
  try {
    roleOutcome = { status: "written", role: "host", nodeId: "fixture", configPath: sample.paths.configPath };
    await sample.plan(ok);
    const outcome = await runInstall({ role: "host", nodeId: "fixture", overwrite: false, registerClaudeCorpus: true, claudeExecutable: sample.executable },
      { docker: ABSENT_DOCKER, environment: sample.inputs.environment, platform: "darwin", architecture: "arm64", repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)),
        runningNodeVersion: process.version, warn: line => output.push(line) });
    assert.equal(installCommandResult(outcome).exitCode, 0, output.join("\n"));
    assert.deepEqual((await sample.calls()).map(call => call.args.slice(0, 2)), [["--version"], ["mcp", "add-json"]]);
  } finally { await sample.cleanup(); }
});
