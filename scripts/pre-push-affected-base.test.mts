import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readTestTimeout } from "./run-package-tests.mts";

import {

  preparePrePushTurboPlan,
  resolvePrePushAffectedBase,
  turboInvocationForBase,
} from "./pre-push-affected-base.mts";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

function checkTurbo(output: string, expected: number, message: RegExp, empty = false): void {
  withGitRepository((directory, head) => {
    writeFileSync(join(directory, process.platform === "win32" ? "pnpm.cmd" : "pnpm"),
      process.platform === "win32" ? '@node "%~dp0pnpm.cjs" %*\r\n' : '#!/bin/sh\nexec node "$(dirname "$0")/pnpm.cjs" "$@"\n',
      { mode: 0o755 });
    writeFileSync(join(directory, "pnpm.cjs"), `
      if (process.argv.includes("--dry=json")) console.log(JSON.stringify({ packages: [], tasks: ${empty ? "[]" : '[{ package: "fixture" }]'} }));
      else { console.log(${JSON.stringify(output)}); process.exitCode = ${empty ? 99 : 0}; }
    `);
    const inherited = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !["path", "npm_execpath"].includes(key.toLowerCase())));
    const result = runCommand(process.execPath, [join(repositoryRoot, ".githooks/pre-push.mts")], {
      cwd: directory, input: pushRef(head),
      env: { ...inherited, PATH: [directory, dirname(process.execPath), process.env.PATH].join(delimiter), TURBO_CACHE_DIR: directory },
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, message);
  });
}

void test("the pre-push gate refuses incomplete Turbo counts after exit zero", () =>
  checkTurbo("  Tasks:    1 successful, 2 total", 1, /pre-push: .*1 successful, 2 total/u));

void test("the pre-push gate refuses a shutdown even when counts match", () =>
  checkTurbo("Shutting down Turborepo tasks...\n  Tasks:    2 successful, 2 total", 1, /pre-push: .*2 successful, 2 total/u));

void test("the pre-push gate accepts complete Turbo counts", () =>
  checkTurbo("  Tasks:    2 successful, 2 total", 0, /pre-push: all checks passed/u));

void test("the pre-push gate skips zero affected packages", () =>
  checkTurbo("", 0, /no package is affected; build and typecheck were skipped/u, true));

void test("a failed Turbo dry run names its cause when pnpm wrote it to stdout", () => {
  withGitRepository((directory) => {
    const credentialedUrl = "https://fake-user:fake-password@127.0.0.1:4873/fixture";
    const failedPlan = (stderr: string, stdout = `GET ${credentialedUrl}\n[ERR_PNPM_NO_OFFLINE_TARBALL] missing from the store`, signal: string | null = null) =>
      preparePrePushTurboPlan(
        { kind: "full", reason: "test", comparandRef: "none", comparandSha: "none" },
        {},
        {
          workingDirectory: directory,
          spawnSync: (() => ({ pid: 0, output: [], signal, status: signal === null ? 1 : null, stderr, stdout })) as unknown as typeof spawnSync,
        },
      );
    const reasonOf = (plan: ReturnType<typeof failedPlan>) => plan.kind === "error" ? plan.reason : assert.fail("the plan must be an error");

    mkdirSync(join(directory, "node_modules", ".pnpm"), { recursive: true });
    assert.match(reasonOf(failedPlan("    at runPnpmCli (pnpm.mjs:1:1)")), /ERR_PNPM_NO_OFFLINE_TARBALL.*no finished pnpm install.*pnpm install --frozen-lockfile/u);
    writeFileSync(join(directory, "node_modules", ".modules.yaml"), "");
    const reason = reasonOf(failedPlan(""));
    assert.match(reason, /ERR_PNPM_NO_OFFLINE_TARBALL/u);
    assert.doesNotMatch(reason, /fake-password|127\.0\.0\.1/u);
    assert.equal(reasonOf(failedPlan("", "", "SIGKILL")), "Turbo dry run was stopped by SIGKILL");
  });
});

function runCommand(command: string, args: string[], options: Omit<SpawnSyncOptionsWithStringEncoding, "encoding">) {
  return spawnSync(command, args, {
    ...options,
    encoding: "utf8",
    timeout: readTestTimeout(undefined, "hangCeilingMs"),
    windowsHide: true,
  });
}

function gitCommand(cwd: string, ...argumentsList: string[]): string {
  const result = runCommand("git", argumentsList, { cwd });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function withGitRepository(body: (repositoryPath: string, baseSha: string) => void): void {
  const repositoryPath = mkdtempSync(join(repositoryRoot, ".pre-push-affected-test-"));
  try {
    gitCommand(repositoryPath, "init", "-b", "main");
    gitCommand(repositoryPath, "config", "user.name", "Pre-push test");
    gitCommand(repositoryPath, "config", "user.email", "pre-push-test@example.invalid");
    writeFileSync(join(repositoryPath, "base.txt"), "base\n");
    gitCommand(repositoryPath, "add", "base.txt");
    gitCommand(repositoryPath, "commit", "-m", "base commit");
    const baseSha = gitCommand(repositoryPath, "rev-parse", "HEAD");
    gitCommand(repositoryPath, "update-ref", "refs/remotes/origin/main", baseSha);
    gitCommand(
      repositoryPath,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    body(repositoryPath, baseSha);
  } finally {
    rmSync(repositoryPath, { force: true, recursive: true });
  }
}

function commitFile(repositoryPath: string, fileName: string, contents: string): string {
  writeFileSync(join(repositoryPath, fileName), contents);
  gitCommand(repositoryPath, "add", fileName);
  gitCommand(repositoryPath, "commit", "-m", `add ${fileName}`);
  return gitCommand(repositoryPath, "rev-parse", "HEAD");
}

function pushRef(localSha: string, remoteSha: string = localSha, branch: string = "feature"): string {
  return `refs/heads/${branch} ${localSha} refs/heads/${branch} ${remoteSha}\n`;
}

void test("the pushed commit resolves against the remote default branch merge base", () => {
  withGitRepository((repositoryPath, baseSha) => {
    gitCommand(repositoryPath, "checkout", "-b", "feature");
    const pushedSha = commitFile(repositoryPath, "feature.txt", "feature\n");
    const resolution = resolvePrePushAffectedBase(pushRef(pushedSha), repositoryPath);

    assert.deepEqual(resolution, {
      kind: "affected",
      baseSha,
      headSha: pushedSha,
      comparandRef: "refs/remotes/origin/HEAD",
      comparandSha: baseSha,
    });
    if (resolution.kind !== "affected") {
      assert.fail("a related pushed commit must produce an affected base");
    }
    const invocation = turboInvocationForBase(resolution, {});
    assert.deepEqual(invocation.arguments, ["run", "build", "typecheck", "--affected"]);
    assert.equal(invocation.environment["TURBO_SCM_BASE"], baseSha);
    assert.equal(invocation.environment["TURBO_SCM_HEAD"], pushedSha);
  });
});


void test("no origin default branch runs the full task set without affected filtering", () => {
  withGitRepository((repositoryPath) => {
    gitCommand(repositoryPath, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    gitCommand(repositoryPath, "checkout", "-b", "feature");
    const pushedSha = commitFile(repositoryPath, "feature.txt", "feature\n");
    const resolution = resolvePrePushAffectedBase(pushRef(pushedSha), repositoryPath);

    assert.equal(resolution.kind, "full");
    if (resolution.kind !== "full") {
      assert.fail("missing origin/HEAD must select the full task set");
    }
    assert.match(resolution.reason, /refs\/remotes\/origin\/HEAD/);
    const invocation = turboInvocationForBase(resolution, {
      TURBO_SCM_BASE: "stale-base",
      TURBO_SCM_HEAD: "stale-head",
    });
    assert.deepEqual(invocation.arguments, ["run", "build", "typecheck"]);
    assert.equal(invocation.arguments.includes("--affected"), false);
    assert.equal(invocation.environment["TURBO_SCM_BASE"], undefined);
    assert.equal(invocation.environment["TURBO_SCM_HEAD"], undefined);
  });
});
