import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { inspectAgentEnvironment } from "../src/index.ts";

interface TestFixture {
  root: string;
  bin: string;
  cleanup: () => Promise<void>;
}

async function createFixture(): Promise<TestFixture> {
  const root = await mkdtemp(join(tmpdir(), "cairn-agent-environment-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(root, ".nvmrc"), "22.23.4\n");
  return {
    root,
    bin,
    cleanup: async () => rm(root, { force: true, recursive: true }),
  };
}

async function addExecutable(directory: string, name: string): Promise<void> {
  const executablePath = join(directory, name);
  await writeFile(executablePath, "#!/bin/sh\nexit 0\n");
  await chmod(executablePath, 0o755);
}

// Windows resolves a CLI only through a PATHEXT suffix, so the fixture is a .CMD there.
function agentCliPath(directory: string, name: string): string {
  return join(directory, process.platform === "win32" ? `${name}.CMD` : name);
}

async function addAgentCli(directory: string, name: string): Promise<void> {
  await addExecutable(directory, process.platform === "win32" ? `${name}.CMD` : name);
}

function environmentFor(fixture: TestFixture, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PATH: fixture.bin, ...extra };
}

function assertSecretAbsent(output: string, secretValue: string): void {
  assert.equal(output.includes(secretValue), false, "API key values must not appear in environment output");
}

function withPlatform(platform: NodeJS.Platform, run: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(descriptor?.configurable, "process.platform must be configurable for platform-specific checks");
  Object.defineProperty(process, "platform", { ...descriptor, value: platform });
  try {
    run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

for (const present of ["claude", "codex"]) void test(`an environment with only ${present} can launch`, async () => {
  const fixture = await createFixture();
  try {
    await addAgentCli(fixture.bin, present);
    const report = inspectAgentEnvironment({ repositoryRoot: fixture.root, runningNodeVersion: "v22.23.4",
      environment: environmentFor(fixture, { PROCESS_LAUNCHED_BY_Q: "1" }) });
    assert.equal(report.canLaunch, true);
  } finally { await fixture.cleanup(); }
});

void test("reports each missing agent CLI by name", async () => {
  const fixture = await createFixture();
  try {
    await mkdir(join(fixture.bin, "codex"));
    const report = inspectAgentEnvironment({
      environment: environmentFor(fixture),
      repositoryRoot: fixture.root,
      runningNodeVersion: "22.23.4",
      workingDirectory: fixture.root,
    });

    assert.deepEqual(report.codex, { name: "codex", status: "missing" });
    assert.deepEqual(report.claude, { name: "claude", status: "missing" });
    assert.equal(report.canLaunch, false);
  } finally {
    await fixture.cleanup();
  }
});

void test("reports the resolved path for each available agent CLI", async () => {
  const fixture = await createFixture();
  try {
    await addAgentCli(fixture.bin, "codex");
    await addAgentCli(fixture.bin, "claude");
    const report = inspectAgentEnvironment({
      environment: environmentFor(fixture, { PROCESS_LAUNCHED_BY_Q: "1" }),
      repositoryRoot: fixture.root,
      runningNodeVersion: "v22.23.4",
      workingDirectory: fixture.root,
    });

    assert.deepEqual(report.codex, { name: "codex", status: "found", path: agentCliPath(fixture.bin, "codex") });
    assert.deepEqual(report.claude, { name: "claude", status: "found", path: agentCliPath(fixture.bin, "claude") });
    assert.equal(report.node.status, "matches");
    assert.equal(report.processLaunchedByQ.status, "set");
    assert.equal(report.anthropicApiKey.status, "absent");
    assert.equal(report.canLaunch, true);

    if (process.platform !== "win32") {
      await addExecutable(fixture.root, "codex");
      const currentDirectoryReport = inspectAgentEnvironment({
        environment: environmentFor({ ...fixture, bin: `${delimiter}${fixture.bin}` }, { PROCESS_LAUNCHED_BY_Q: "1" }),
        repositoryRoot: fixture.root,
        runningNodeVersion: "22.23.4",
        workingDirectory: fixture.root,
      });

      assert.deepEqual(currentDirectoryReport.codex, {
        name: "codex",
        status: "found",
        path: join(fixture.root, "codex"),
      });
    }
  } finally {
    await fixture.cleanup();
  }
});

void test("reads Windows environment variable names without case sensitivity", async () => {
  const fixture = await createFixture();
  try {
    await addExecutable(fixture.bin, "codex.cmd");
    await addExecutable(fixture.bin, "claude.cmd");
    await addExecutable(fixture.bin, "codex.CMD");
    await addExecutable(fixture.bin, "claude.CMD");
    const environment: NodeJS.ProcessEnv = {
      Path: fixture.bin,
      Pathext: ".cmd",
      process_launched_by_q: "1",
      anthropic_api_key: "key-sentinel",
    };

    withPlatform("win32", () => {
      const report = inspectAgentEnvironment({
        environment,
        repositoryRoot: fixture.root,
        runningNodeVersion: "22.23.4",
        workingDirectory: fixture.root,
      });

      assert.deepEqual(report.codex, { name: "codex", status: "found", path: join(fixture.bin, "codex.cmd") });
      assert.deepEqual(report.claude, { name: "claude", status: "found", path: join(fixture.bin, "claude.cmd") });
      assert.deepEqual(report.processLaunchedByQ, { name: "PROCESS_LAUNCHED_BY_Q", status: "set" });
      assert.deepEqual(report.anthropicApiKey, { name: "ANTHROPIC_API_KEY", status: "present" });
      assert.equal(report.canLaunch, true);

      const defaultSuffixEnvironment: NodeJS.ProcessEnv = {
        Path: fixture.bin,
        process_launched_by_q: "1",
      };
      const defaultSuffixReport = inspectAgentEnvironment({
        environment: defaultSuffixEnvironment,
        repositoryRoot: fixture.root,
        runningNodeVersion: "22.23.4",
        workingDirectory: fixture.root,
      });
      assert.deepEqual(defaultSuffixReport.codex, {
        name: "codex",
        status: "found",
        path: join(fixture.bin, "codex.CMD"),
      });
      assert.deepEqual(defaultSuffixReport.claude, {
        name: "claude",
        status: "found",
        path: join(fixture.bin, "claude.CMD"),
      });
      assert.equal(defaultSuffixReport.canLaunch, true);

      const emptySuffixReport = inspectAgentEnvironment({
        environment: { Path: fixture.bin, Pathext: "" },
        repositoryRoot: fixture.root,
        runningNodeVersion: "22.23.4",
        workingDirectory: fixture.root,
      });
      assert.deepEqual(emptySuffixReport.codex, {
        name: "codex",
        status: "could-not-check",
        reason: "PATHEXT is unavailable",
      });
    });

    withPlatform("darwin", () => {
      const report = inspectAgentEnvironment({
        environment,
        repositoryRoot: fixture.root,
        runningNodeVersion: "22.23.4",
        workingDirectory: fixture.root,
      });

      assert.deepEqual(report.codex, { name: "codex", status: "could-not-check", reason: "PATH is unavailable" });
      assert.deepEqual(report.processLaunchedByQ, { name: "PROCESS_LAUNCHED_BY_Q", status: "missing" });
      assert.deepEqual(report.anthropicApiKey, { name: "ANTHROPIC_API_KEY", status: "absent" });
    });

  } finally {
    await fixture.cleanup();
  }
});

void test("reports actual and pinned Node versions when they differ", async () => {
  const fixture = await createFixture();
  try {
    const report = inspectAgentEnvironment({
      environment: environmentFor(fixture),
      repositoryRoot: fixture.root,
      runningNodeVersion: "24.0.0",
      workingDirectory: fixture.root,
    });

    assert.deepEqual(report.node, {
      name: "node",
      status: "mismatch",
      actual: "24.0.0",
      expected: "22.23.4",
    });
  } finally {
    await fixture.cleanup();
  }
});

void test("reports a missing PROCESS_LAUNCHED_BY_Q value", async () => {
  const fixture = await createFixture();
  try {
    const report = inspectAgentEnvironment({
      environment: environmentFor(fixture),
      repositoryRoot: fixture.root,
      runningNodeVersion: "22.23.4",
      workingDirectory: fixture.root,
    });

    assert.deepEqual(report.processLaunchedByQ, { name: "PROCESS_LAUNCHED_BY_Q", status: "missing" });
  } finally {
    await fixture.cleanup();
  }
});

void test("reports API key presence without returning the key value", async () => {
  const fixture = await createFixture();
  const secretSentinel = "never-return-this-value";
  try {
    assert.throws(
      () => assertSecretAbsent(`ANTHROPIC_API_KEY=${secretSentinel}`, secretSentinel),
      assert.AssertionError,
    );
    process.stdout.write("ABSENCE_CONTROL=assertion failed for sentinel-containing output\n");

    await addAgentCli(fixture.bin, "codex");
    await addAgentCli(fixture.bin, "claude");
    const report = inspectAgentEnvironment({
      environment: environmentFor(fixture, {
        PROCESS_LAUNCHED_BY_Q: "1",
        ANTHROPIC_API_KEY: secretSentinel,
      }),
      repositoryRoot: fixture.root,
      runningNodeVersion: "22.23.4",
      workingDirectory: fixture.root,
    });

    assert.deepEqual(report.anthropicApiKey, { name: "ANTHROPIC_API_KEY", status: "present" });
    assertSecretAbsent(JSON.stringify(report), secretSentinel);
    process.stdout.write("ABSENCE_CHECK=passed for the real environment report\n");
    assert.equal(report.canLaunch, true);
  } finally {
    await fixture.cleanup();
  }
});

void test("reports a missing repository Node pin as unavailable", async () => {
  const fixture = await createFixture();
  try {
    await rm(join(fixture.root, ".nvmrc"));
    const report = inspectAgentEnvironment({
      environment: environmentFor(fixture),
      repositoryRoot: fixture.root,
      runningNodeVersion: "22.23.4",
      workingDirectory: fixture.root,
    });

    assert.deepEqual(report.node, {
      name: "node",
      status: "could-not-check",
      reason: "The repository Node pin could not be read",
    });
    assert.equal(report.canLaunch, false);
  } finally {
    await fixture.cleanup();
  }
});
