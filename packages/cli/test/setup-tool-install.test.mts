import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as nativeJoin, posix } from "node:path";
import test, { mock } from "node:test";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";
import { answerToolPowerShell, type ToolPowerShellAnswer } from "./support/setup-tool-powershell.mts";
import { darwinPrivateTempDirectory } from "../../../test-support/darwin-file-fixtures.mts";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import { OutsideCommandFailure, withOutsideCommandStep } from "../src/outside-command.ts";
import { SteppedClock } from "./support/setup-clock.mts";

const join = posix.join.bind(posix);
const tarProgram = process.platform === "win32" ? nativeJoin(process.env.SystemRoot!, "System32", "tar.exe") : "/usr/bin/tar";
const originalFetch = globalThis.fetch;

const fixture = "#!/bin/sh\nprintf 'herdr 0.9.5\\n'\n";
const originalSpec = await import("../src/setup-tool-spec.ts");
mock.module("../src/setup-tool-spec.ts", { namedExports: {
  ...originalSpec,
  herdrAsset: () => ({ asset: "fixture-herdr", sha256: createHash("sha256").update(fixture).digest("hex") }),
} });
let inspectPublish: ((source: string, target: string) => Promise<void>) | undefined;
const filesystem = await import("node:fs/promises");
mock.module("node:fs/promises", { namedExports: { ...filesystem, rename: async (source: string, target: string) => {
  await inspectPublish?.(source, target);
  return filesystem.rename(source, target);
}, access: async (path: string, mode = 0) => {
  if (process.platform === "win32") {
    const metadata = await lstat(path);
    const required = (mode & 2 ? 0o200 : 0) | (mode & 1 ? 0o100 : 0);
    if ((metadata.mode & required) !== required) {
      throw Object.assign(new Error("Darwin fixture access denied"), { code: "EACCES" });
    }
  }
  return filesystem.access(path, mode);
} } });
const originalProcess = await import("../src/setup-tool-process.ts");
const powerShellAnswer: ToolPowerShellAnswer = { output: undefined, scripts: [] };
const runFixtureProcess: typeof originalProcess.runToolProcess = (context, program, argumentsList, environment, options) =>
  originalProcess.runToolProcess(context, program === "/usr/bin/tar" ? tarProgram : program, argumentsList, environment, options);
mock.module("../src/setup-tool-process.ts", { namedExports: { ...originalProcess,
  runToolProcess: answerToolPowerShell(runFixtureProcess, powerShellAnswer),
} });
const { installToolFiles } = await import("../src/setup-tool-install.ts");
const { exposeToolDirectory } = await import("../src/setup-tool-platform.ts");
const { createSetupToolRuntime } = await import("../src/setup-tool-runtime.ts");

async function sandbox(run: (context: SetupToolContext, home: string) => Promise<void>): Promise<void> {
  const backing = await filesystem.realpath(await darwinPrivateTempDirectory(nativeJoin(tmpdir(), "setup-tools-")));
  const home = process.platform === "win32" ? backing.replaceAll("\\", "/") : backing;
  const context: SetupToolContext = { platform: "darwin", architecture: "arm64", environment: { ...process.env, HOME: home, SHELL: "/bin/zsh", ZDOTDIR: home }, signal: new AbortController().signal };
  try { await run(context, home); }
  finally {
    if (globalThis.fetch !== originalFetch) (globalThis.fetch as typeof fetch & { mock?: { restore(): void } }).mock?.restore();
    globalThis.fetch = originalFetch;
    await rm(backing, { recursive: true, force: true });
  }
}

void test("a verified download becomes executable and resolves from the next login shell", { skip: process.platform !== "darwin" }, async () => {
  await sandbox(async (context, home) => {
    const request = mock.method(globalThis, "fetch", () => Promise.resolve(new Response(fixture)));
    await installToolFiles(context, "herdr");
    const executable = join(home, ".local/share/cairn/tools/herdr-0.9.5/herdr");
    assert.equal(await readFile(executable, "utf8"), fixture);
    assert.equal((await lstat(executable)).mode & 0o777, 0o700);
    const runtime = createSetupToolRuntime(context);
    assert.equal(await runtime.resolve("herdr"), executable);
    assert.equal((await runtime.version(executable)).trim(), "herdr 0.9.5");
    const profile = await readFile(join(home, ".zprofile"), "utf8");
    await installToolFiles(context, "herdr");
    assert.equal(await readFile(join(home, ".zprofile"), "utf8"), profile);
    assert.equal(request.mock.callCount(), 1);
    assert.deepEqual(await readdir(join(home, ".local/share/cairn/tools")), ["herdr-0.9.5"]);
  });
});

void test("an older herdr that .zshrc puts back ahead of Cairn's copy is refused by name before setup writes anything", { skip: process.platform !== "darwin" }, async () => {
  const { installSetupTool } = await import("../src/setup-tools.ts");
  await sandbox(async (context, home) => {
    const ours = join(home, ".local/share/cairn/tools/herdr-0.9.5");
    await mkdir(ours, { recursive: true, mode: 0o700 });
    await writeFile(join(ours, "herdr"), fixture, { mode: 0o700 });
    await mkdir(join(home, "old-bin"), { mode: 0o700 });
    await writeFile(join(home, "old-bin/herdr"), "#!/bin/sh\nprintf 'herdr 0.9.1\\n'\n", { mode: 0o700 });
    await writeFile(join(home, ".zshrc"), `export PATH='${join(home, "old-bin")}':"$PATH"\n`);
    await exposeToolDirectory(context, ours);
    const profilePath = join(home, ".zprofile");
    const profile = await readFile(profilePath, "utf8");
    const files = (await readdir(home)).sort();
    assert.deepEqual(await installSetupTool("herdr", context, createSetupToolRuntime(context)), {
      state: "conflicting",
      reason: `herdr 0.9.1 at ${join(home, "old-bin/herdr")} comes before Cairn's herdr 0.9.5 at ${join(ours, "herdr")} on PATH. Remove or update it, or put ${ours} ahead of it on PATH.`,
      path: join(home, "old-bin/herdr"),
    });
    assert.equal(await readFile(profilePath, "utf8"), profile);
    assert.deepEqual((await readdir(home)).sort(), files);
  });
});

void test("setup puts an already installed Herdr back on a zsh login PATH", { skip: process.platform !== "darwin" }, async () => {
  const { installSetupTool } = await import("../src/setup-tools.ts");
  await sandbox(async (context, home) => {
    const ours = join(home, ".local/share/cairn/tools/herdr-0.9.5");
    const program = join(ours, "herdr");
    const oldDirectory = join(home, "old-bin");
    await mkdir(ours, { recursive: true, mode: 0o700 });
    await writeFile(program, fixture, { mode: 0o700 });
    await mkdir(oldDirectory, { mode: 0o700 });
    await writeFile(join(oldDirectory, "herdr"), "#!/bin/sh\nprintf 'herdr 0.9.1\\n'\n", { mode: 0o700 });
    const toolContext = { ...context, environment: { ...context.environment, PATH: `${oldDirectory}:/usr/bin:/bin` } };
    const runtime = createSetupToolRuntime(toolContext);
    assert.equal(await runtime.resolve("herdr"), join(oldDirectory, "herdr"));
    assert.deepEqual(await installSetupTool("herdr", toolContext, runtime), { state: "done-and-ours", reason: "herdr ready", path: program });
    assert.equal(await readFile(program, "utf8"), fixture);
    assert.equal(await runtime.herdrDirectoryExposed?.(ours), true);
  });
});

void test("Cairn's herdr is found only as a file in its pinned tools folder", async () => {
  await sandbox(async (context, home) => {
    const runtime = createSetupToolRuntime(context);
    const ours = join(home, ".local/share/cairn/tools/herdr-0.9.5");
    assert.equal(await runtime.installedHerdr?.(), undefined);
    await mkdir(join(ours, "herdr"), { recursive: true, mode: 0o700 });
    assert.equal(await runtime.installedHerdr?.(), undefined);
    await rm(join(ours, "herdr"), { recursive: true });
    await writeFile(join(ours, "herdr"), fixture, { mode: 0o700 });
    assert.equal(await runtime.installedHerdr?.(), join(ours, "herdr"));
  });
});

void test("tool downloads retry transient HTTP failures with bounded backoff", async () => {
  for (const status of [429, 504]) await sandbox(async (context, home) => {
    const delays: number[] = [];
    let requests = 0;
    globalThis.fetch = () => Promise.resolve(new Response(++requests <= 2 ? "unavailable" : fixture, { status: requests <= 2 ? status : 200 }));
    await installToolFiles({ ...context, downloadDelay: (milliseconds, signal) => {
      signal.throwIfAborted();
      delays.push(milliseconds);
      return Promise.resolve();
    } }, "herdr");
    assert.equal(await readFile(join(home, ".local/share/cairn/tools/herdr-0.9.5/herdr"), "utf8"), fixture);
    assert.equal(requests, 3);
    assert.deepEqual(delays, [5_000, 10_000]);
  });
  await sandbox(async (context) => {
    const delays: number[] = [];
    let requests = 0;
    let elapsed = 0;
    const controller = new AbortController();
    const clock = new SteppedClock();
    clock.set(() => controller.abort(new Error("Step deadline")), 40_000);
    globalThis.fetch = () => { requests += 1; assert.ok(requests <= 4, "no request after the step deadline"); return Promise.resolve(new Response("unavailable", { status: 504 })); };
    await assert.rejects(withOutsideCommandStep({ signal: controller.signal, milliseconds: 40_000, clock, now: () => elapsed }, () =>
      installToolFiles({ ...context, downloadDelay: (milliseconds) => { delays.push(milliseconds); elapsed = Math.min(elapsed + milliseconds, 40_000); clock.advance(milliseconds); return Promise.resolve(); } }, "herdr")), /step deadline.*Log:/u);
    assert.equal(requests, 4);
    assert.deepEqual(delays, [5_000, 10_000, 20_000, 25_000]);
  });
});

void test("tool downloads report permanent HTTP failures without retrying", async () => {
  for (const status of [403, 404]) await sandbox(async (context) => {
    let requests = 0;
    globalThis.fetch = () => { requests += 1; return Promise.resolve(new Response("missing", { status })); };
    await assert.rejects(installToolFiles({ ...context, downloadDelay: () => { assert.fail("no retry delay"); } }, "herdr"),
      new RegExp(`download failed \\(${status}\\)\\. Log:`, "u"));
    assert.equal(requests, 1);
  });
});

void test("failed, empty and corrupt downloads never publish a tool or PATH line", async () => {
  for (const [index, response] of [() => new Response("bad checksum"), () => new Response(""), () => new Response(null), () => new Response("no", { status: 404 }), () => { throw new Error("offline"); }].entries()) {
    await sandbox(async (context, home) => {
      mock.method(globalThis, "fetch", response);
      const failure: unknown = await installToolFiles(context, "herdr").then(() => assert.fail("download succeeded"), (cause: unknown) => cause);
      const error = failure instanceof originalSpec.SetupToolConflict ? failure.cause : failure;
      assert.ok(error instanceof OutsideCommandFailure);
      const row = JSON.parse((await readFile(error.logPath, "utf8")).trim()) as { exitCode: number | null; stderrTail: string };
      assert.notEqual(row.exitCode, 0);
      if (index === 4) assert.match(row.stderrTail, /offline/u);
      assert.deepEqual(await readdir(join(home, ".local/share/cairn/tools")), []);
      await assert.rejects(lstat(join(home, ".zprofile")), { code: "ENOENT" });
    });
  }
});

void test("an existing target or symlink is left untouched", async () => {
  await sandbox(async (context, home) => {
    const tools = join(home, ".local/share/cairn/tools");
    await mkdir(tools, { recursive: true, mode: 0o700 });
    const target = join(tools, "herdr-0.9.5");
    await writeFile(target, "keep");
    mock.method(globalThis, "fetch", () => assert.fail("no download"));
    await assert.rejects(installToolFiles(context, "herdr"), /conflicts/u);
    assert.equal(await readFile(target, "utf8"), "keep");
    await rm(target);
    await linkDirectory(home, target);
    await assert.rejects(installToolFiles(context, "herdr"), /conflicts/u);
    assert.equal((await lstat(target)).isSymbolicLink(), true);
  });
});

void test("PATH edits quote spaces and apostrophes and append through owned symlink profiles", async (testContext) => {
  await sandbox(async (context, home) => {
    const profile = join(home, ".zprofile");
    await writeFile(profile, "export KEEP_ME=yes\n");
    const directory = join(home, "a space's tool");
    await exposeToolDirectory(context, directory);
    const once = await readFile(profile, "utf8");
    assert.ok(once.startsWith("export KEEP_ME=yes\n"));
    assert.ok(once.includes("'\\''"));
    await exposeToolDirectory(context, directory);
    assert.equal(await readFile(profile, "utf8"), once);
    await testContext.test("owned profile symlink", { skip: fileSymlinkSkip }, async () => {
      await rm(profile);
      await writeFile(join(home, "other"), "unchanged");
      await symlink(join(home, "other"), profile);
      await exposeToolDirectory(context, directory);
      assert.ok((await readFile(join(home, "other"), "utf8")).startsWith("unchanged\n"));
      assert.equal((await lstat(profile)).isSymbolicLink(), true);
    });
  });
});

void test("an unsupported POSIX shell is refused before the real lookup spawn", async () => {
  const { checkSetupTool } = await import("../src/setup-tools.ts");
  await sandbox(async (context, home) => {
    const shell = join(home, "fish");
    const spawned = join(home, "shell-started");
    await writeFile(shell, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(spawned)}, 'started');\n`, { mode: 0o700 });
    const local = { ...context, environment: { ...context.environment, SHELL: shell } };
    mock.method(globalThis, "fetch", () => assert.fail("no network during check"));
    assert.deepEqual(await checkSetupTool("herdr", local), { state: "conflicting", reason: "Use zsh or bash for setup" });
    await assert.rejects(lstat(spawned), { code: "ENOENT" });
    await assert.rejects(lstat(join(home, ".local")), { code: "ENOENT" });
  });
});

void test("checks of every absent tool perform no network or filesystem writes", async () => {
  const { checkSetupTool, installSetupTool } = await import("../src/setup-tools.ts");
  await sandbox(async (context, home) => {
    const request = mock.method(globalThis, "fetch", () => Promise.resolve(new Response(fixture)));
    const runtime = { ...createSetupToolRuntime(context), resolve: () => Promise.resolve(undefined) };
    for (const tool of ["herdr", "cloudflared", "claude", "codex"] as const) assert.equal((await checkSetupTool(tool, context, runtime)).state, "absent");
    assert.equal(request.mock.callCount(), 0);
    assert.deepEqual(await readdir(home), []);
    await installSetupTool("herdr", context, runtime);
    assert.equal(request.mock.callCount(), 1);
  });
});

void test("new tools and staging output stay private under umask 002", async () => {
  await sandbox(async (context, home) => {
    mock.method(globalThis, "fetch", () => Promise.resolve(new Response(fixture)));
    const previous = process.umask(0o002);
    try { await installToolFiles(context, "herdr"); } finally { process.umask(previous); }
    for (const suffix of [".local", ".local/share", ".local/share/cairn", ".local/share/cairn/tools", ".local/share/cairn/tools/herdr-0.9.5"]) assert.equal((await lstat(join(home, suffix))).mode & 0o777, 0o700);
    await createSetupToolRuntime(context).preflight!("herdr");
  });
});

void test("cloudflared downloads require the matching release asset digest", async () => {
  for (const mode of ["mismatch", "missing", "valid"] as const) await sandbox(async (context, home) => {
    await writeFile(join(home, "cloudflared"), "#!/bin/sh\nprintf 'cloudflared version 2026.10.0\\n'\n");
    const payload = execFileSync(tarProgram, ["-czf", "-", "-C", home, "cloudflared"], { windowsHide: true });
    const digest = mode === "missing" ? undefined : `sha256:${mode === "valid" ? createHash("sha256").update(payload).digest("hex") : "0".repeat(64)}`;
    const requested: string[] = [];
    mock.method(globalThis, "fetch", (url: string) => {
      requested.push(url);
      const release = { assets: [{
        name: "cloudflared-darwin-arm64.tgz",
        browser_download_url: "https://github.com/cloudflare/cloudflared/releases/download/current/fixture",
        digest,
      }] };
      return Promise.resolve(new Response(url.includes("api.github.com") ? JSON.stringify(release) : payload));
    });
    if (mode === "valid") await installToolFiles(context, "cloudflared");
    else await assert.rejects(installToolFiles(context, "cloudflared"), mode === "missing" ? /checksum is missing/u : /checksum differs/u);
    assert.equal(requested[0], "https://api.github.com/repos/cloudflare/cloudflared/releases/latest");
    assert.equal(requested.length, mode === "missing" ? 1 : 2);
    assert.deepEqual(await readdir(join(home, ".local/share/cairn/tools")), mode === "valid" ? ["cloudflared"] : []);
  });
});
