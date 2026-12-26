import assert from "node:assert/strict";
import { appendFile, chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { readReceipt, receiptPath } from "@cairn/contract/install-receipt";
import { exposeToolDirectory, toolDirectoryExposed } from "../src/setup-tool-platform.ts";
import fc from "fast-check";
import { CLOUDFLARED_ASSETS, cloudflaredAsset, HERDR_ASSETS, herdrAsset, SetupToolConflict, type SetupToolContext, type SetupToolRuntime } from "../src/setup-tool-spec.ts";
import { checkSetupTool, installSetupTool, selectedSetupTools, createSetupToolSteps } from "../src/setup-tools.ts";

const context: SetupToolContext = { platform: "darwin", architecture: "arm64", environment: { HOME: "/fixture/user" }, signal: new AbortController().signal };
const versions = { herdr: "herdr 0.9.5", cloudflared: "cloudflared version 2026.10.0 (built now)", claude: "2.1.302 (Claude Code)", codex: "codex-cli 0.119.0" };

void test("release pins cover exactly the supported OS and CPU pairs", () => {
  assert.deepEqual(HERDR_ASSETS, {
    "darwin/arm64": { asset: "herdr-macos-aarch64", sha256: "fb77c2232a05a8035421382c894392f4174e4e38a18e48af3dd0290157c3a7e2" },
    "darwin/x64": { asset: "herdr-macos-x86_64", sha256: "5fb0a908ec7f6745e3e245738b06bfad56c46391c391ab3c0955fbead01f1369" },
    "win32/x64": { asset: "herdr-windows-x86_64.zip", sha256: "d2c6c9c971c43a0bfdde8c692a9a1a7a45c3e4807cd01ae45662b4734fac1cbf" },
  });
  assert.equal(herdrAsset({ platform: "darwin", architecture: "x64" }).asset, "herdr-macos-x86_64");
  assert.throws(() => herdrAsset({ platform: "win32", architecture: "arm64" }), /Unsupported/u);
});

void test("cloudflared pins cover exactly the supported OS and CPU pairs", () => {
  assert.deepEqual(CLOUDFLARED_ASSETS, {
    "darwin/arm64": { asset: "cloudflared-darwin-arm64.tgz", sha256: "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3" },
    "darwin/x64": { asset: "cloudflared-darwin-amd64.tgz", sha256: "f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97" },
    "win32/x64": { asset: "cloudflared-windows-amd64.exe", sha256: "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264" },
  });
  assert.equal(cloudflaredAsset({ platform: "win32", architecture: "x64" }).asset, "cloudflared-windows-amd64.exe");
  assert.throws(() => cloudflaredAsset({ platform: "win32", architecture: "arm64" }), /Unsupported/u);
});

void test("tool selection follows role and each chosen agent exactly once", () => {
  fc.assert(fc.property(fc.constantFrom("host" as const, "member" as const), fc.array(fc.constantFrom("claude" as const, "codex" as const)), (role, agents) => {
    const selected = selectedSetupTools({ role, agents });
    assert.equal(selected.filter((tool) => tool === "herdr").length, 1);
    assert.equal(selected.includes("cloudflared"), role === "host");
    for (const agent of ["claude", "codex"] as const) assert.equal(selected.filter((tool) => tool === agent).length, 0);
  }));
});

for (const tool of ["herdr", "cloudflared"] as const) {
  void test(`${tool}: absent or superseded installs and reruns skip`, async () => {
    let version = tool === "herdr" ? "herdr 0.9.1" : undefined;
    let installs = 0;
    const runtime: SetupToolRuntime = {
      resolve: () => Promise.resolve(version === undefined ? undefined : `/tools/${tool}`),
      version: () => Promise.resolve(version!),
      install: () => { installs += 1; version = versions[tool]; return Promise.resolve(); },
    };
    const progress: string[] = [];
    const observed = { ...context, progress: { isTerminal: false, write: (text: string) => { progress.push(text); } } };
    assert.equal((await checkSetupTool(tool, observed, runtime)).state, "absent");
    assert.deepEqual(await installSetupTool(tool, observed, runtime), { state: "done-and-ours", reason: `${tool} ready`, path: `/tools/${tool}` });
    assert.deepEqual(progress, [`checking ${tool}`, `checking ${tool}`, `installing ${tool}`, `checking ${tool}`].flatMap(label => [`cairn: ${label}\n`, `cairn: ${label}: done\n`]));
    assert.equal((await installSetupTool(tool, context, runtime)).state, "done-and-ours");
    assert.equal(installs, 1);
    version = undefined;
    assert.equal((await checkSetupTool(tool, context, runtime)).state, "absent");
  });

  void test(`${tool}: malformed, empty and wrong-tool versions never install`, async () => {
    for (const value of ["", "0", "different-tool 1.0.0", "herdr 0.9.0"]) {
      const runtime: SetupToolRuntime = { resolve: () => Promise.resolve(`/tools/${tool}`), version: () => Promise.resolve(value), install: () => assert.fail("must not install over a conflict") };
      assert.equal((await installSetupTool(tool, context, runtime)).state, "conflicting");
    }
  });

  void test(`${tool}: failed lookup or execution remains unknown and never installs`, async () => {
    for (const broken of ["resolve", "version"]) {
      const runtime: SetupToolRuntime = {
        resolve: () => { if (broken === "resolve") throw new Error("cannot observe"); return Promise.resolve(`/tools/${tool}`); },
        version: () => { throw new Error("cannot execute"); },
        install: () => assert.fail("must not install after an unknown observation"),
      };
      const reading = await installSetupTool(tool, context, runtime);
      assert.equal(reading.state, "unknown");
      assert.equal(reading.reason, `Cannot check ${tool}`);
    }
  });
}

void test("readback decides an uncertain write, and an empty success is unresolved", async () => {
  for (const [presentAfter, throws, expected] of [[true, true, "done-and-ours"], [false, true, "unknown"], [false, false, "unknown"]] as const) {
    let written = false;
    const runtime: SetupToolRuntime = {
      resolve: () => Promise.resolve(written && presentAfter ? "/tools/herdr" : undefined),
      version: () => Promise.resolve(versions.herdr),
      install: () => { written = true; if (throws) throw new Error("connection dropped"); return Promise.resolve(); },
    };
    assert.equal((await installSetupTool("herdr", context, runtime)).state, expected);
  }
});

void test("installer ownership conflicts stop with their named conflict", async () => {
  const runtime: SetupToolRuntime = { resolve: () => Promise.resolve(undefined), version: () => assert.fail("no version"), install: () => { throw new SetupToolConflict("Tool target conflicts"); } };
  assert.deepEqual(await installSetupTool("herdr", context, runtime), { state: "conflicting", reason: "Tool target conflicts" });
});

void test("cancelled and unsupported runs never start an installer", async () => {
  const runtime: SetupToolRuntime = { resolve: () => assert.fail("no lookup"), version: () => assert.fail("no probe"), install: () => assert.fail("no write") };
  assert.equal((await installSetupTool("herdr", { ...context, signal: AbortSignal.abort() }, runtime)).state, "unknown");
  assert.equal((await installSetupTool("herdr", { ...context, platform: "linux" }, runtime)).state, "conflicting");
});

void test("runner-shaped steps select tools, honour signals and reject unresolved actions", async () => {
  let present = false;
  let installed = false;
  const runtime: SetupToolRuntime = { resolve: () => Promise.resolve(present ? "/tools/herdr" : undefined), version: () => Promise.resolve(versions.herdr), install: () => { installed = true; return Promise.resolve(); } };
  const steps = createSetupToolSteps((answers: { role: "host" | "member"; agents: ("claude" | "codex")[] }) => answers, "arm64", () => runtime);
  const stepContext = { ...context, answers: { role: "member" as const, agents: ["codex" as const] }, repositoryRoot: "/fixture/repo" };
  assert.deepEqual(steps.filter((step) => step.applies(stepContext)).map((step) => step.id), ["tool-herdr"]);
  const step = steps[0]!;
  assert.equal((await step.check(stepContext, context.signal)).state, "absent");
  await assert.rejects(step.action(stepContext, {}, context.signal), /setup did not take effect/u);
  assert.equal(installed, true);
  present = true;
  await step.action(stepContext, {}, context.signal);
  await assert.rejects(step.action(stepContext, {}, AbortSignal.abort()), /abort/iu);
});

void test("agent CLIs remain check-only even when absent", async () => {
  const runtime: SetupToolRuntime = { resolve: () => Promise.resolve(undefined), version: () => assert.fail("no version"), install: () => assert.fail("no agent installer") };
  for (const tool of ["claude", "codex"] as const) assert.equal((await installSetupTool(tool, context, runtime)).state, "absent");
});

void test("an older herdr ahead of Cairn's copy on PATH is refused by name on read-back and before a rerun applies anything", async () => {
  const shadow = "/fixture/user/.local/bin/herdr";
  const ours = "/fixture/user/.local/share/cairn/tools/herdr-0.9.5/herdr";
  let installedCopy: string | undefined;
  let installs = 0;
  let preflights = 0;
  // Premise: the PATH folder reads as exposed and the install hands back nothing to undo, as with an earlier run's line.
  const runtime: SetupToolRuntime = {
    resolve: () => Promise.resolve(shadow),
    version: (path) => Promise.resolve(path === shadow ? "herdr 0.9.1" : versions.herdr),
    install: () => { installs += 1; installedCopy = ours; return Promise.resolve(); },
    installedHerdr: () => Promise.resolve(installedCopy),
    herdrDirectoryExposed: () => Promise.resolve(installedCopy !== undefined),
    preflight: () => { preflights += 1; return Promise.resolve(); },
  };
  const refusal = { state: "conflicting", reason: `herdr 0.9.1 at ${shadow} comes before Cairn's herdr 0.9.5 at ${ours} on PATH. Remove or update it, or put /fixture/user/.local/share/cairn/tools/herdr-0.9.5 ahead of it on PATH.`, path: shadow };
  assert.deepEqual(await installSetupTool("herdr", context, runtime), refusal);
  assert.equal(installs, 1);
  preflights = 0;
  assert.deepEqual(await installSetupTool("herdr", context, runtime), refusal);
  assert.deepEqual([installs, preflights], [1, 0]);
});

void test("a shadowing herdr on Windows is named, and Cairn's own copy in another letter case is not a shadow", async () => {
  const windows: SetupToolContext = { ...context, platform: "win32", architecture: "x64", environment: { USERPROFILE: "C:\\fixture\\user", LOCALAPPDATA: "C:\\fixture\\user\\AppData\\Local" } };
  const ours = "C:\\fixture\\user\\AppData\\Local\\Cairn\\tools\\herdr-0.9.5\\herdr.exe";
  for (const [resolved, expected] of [["C:\\tools\\old\\herdr.exe", "conflicting"], [ours.toUpperCase(), "absent"]] as const) {
    const runtime: SetupToolRuntime = { resolve: () => Promise.resolve(resolved), version: () => Promise.resolve("herdr 0.9.1"), install: () => assert.fail("check only"), installedHerdr: () => Promise.resolve(ours), herdrDirectoryExposed: () => Promise.resolve(true) };
    const reading = await checkSetupTool("herdr", windows, runtime);
    assert.equal(reading.state, expected);
    if (expected === "conflicting") assert.equal(reading.reason, `herdr 0.9.1 at ${resolved} comes before Cairn's herdr 0.9.5 at ${ours} on PATH. Remove or update it, or put C:\\fixture\\user\\AppData\\Local\\Cairn\\tools\\herdr-0.9.5 ahead of it on PATH.`);
  }
});

void test("setup repairs a missing managed Herdr PATH entry and preserves a failed repair", async () => {
  const shadow = "/fixture/tools/old/herdr";
  const managed = "/fixture/tools/herdr-0.9.5/herdr";
  for (const failure of [undefined, new SetupToolConflict("Cannot write the login profile")]) {
    let exposed = false;
    let installs = 0;
    const runtime = {
      resolve: () => Promise.resolve(exposed ? managed : shadow),
      version: (path: string) => Promise.resolve(path === shadow ? "herdr 0.9.1" : versions.herdr),
      install: () => {
        installs += 1;
        if (failure !== undefined) return Promise.reject(failure);
        exposed = true;
        return Promise.resolve();
      },
      installedHerdr: () => Promise.resolve(managed),
      herdrDirectoryExposed: () => Promise.resolve(exposed),
    } satisfies SetupToolRuntime;
    assert.deepEqual(await installSetupTool("herdr", context, runtime), failure === undefined
      ? { state: "done-and-ours", reason: "herdr ready", path: managed }
      : { state: "conflicting", reason: failure.message });
    assert.equal(installs, 1);
  }
});

void test("the pinned herdr, a missing Cairn copy and malformed versions keep their old answers", async () => {
  const pinned: SetupToolRuntime = { resolve: () => Promise.resolve("/elsewhere/herdr"), version: () => Promise.resolve(versions.herdr), install: () => assert.fail("no install"), installedHerdr: () => assert.fail("no Cairn copy lookup") };
  assert.deepEqual(await checkSetupTool("herdr", context, pinned), { state: "done-and-ours", reason: "herdr ready", path: "/elsewhere/herdr" });
  const noCopy: SetupToolRuntime = { resolve: () => Promise.resolve("/elsewhere/herdr"), version: () => Promise.resolve("herdr 0.9.1"), install: () => assert.fail("check only"), installedHerdr: () => Promise.resolve(undefined) };
  assert.deepEqual(await checkSetupTool("herdr", context, noCopy), { state: "absent", reason: "Upgrade herdr" });
  const malformed: SetupToolRuntime = { ...noCopy, version: () => Promise.resolve("herdr nightly"), installedHerdr: () => assert.fail("no Cairn copy lookup") };
  assert.deepEqual(await checkSetupTool("herdr", context, malformed), { state: "conflicting", reason: "herdr version differs", path: "/elsewhere/herdr" });
});

// bash and zsh login files are POSIX shell profiles.
const POSIX_PROFILES = { skip: process.platform === "win32" ? "POSIX shell profile files do not exist on Windows" : false };

/** A member whose login shell reads .zprofile and then .zshrc; each file's export lines put a folder first. */
async function loginProfiles(testContext: TestContext, files: Readonly<{ zprofile?: string; zshrc?: string }>) {
  const home = await mkdtemp(join(tmpdir(), "setup-login-"));
  testContext.after(() => rm(home, { recursive: true, force: true }));
  const older = join(home, "older"), tools = join(home, ".local", "share", "cairn", "tools", "herdr-0.9.5");
  const profile = join(home, ".zprofile");
  if (files.zprofile !== undefined) await writeFile(profile, files.zprofile.replaceAll("OLDER", older).replaceAll("TOOLS", tools));
  if (files.zshrc !== undefined) await writeFile(join(home, ".zshrc"), files.zshrc.replaceAll("OLDER", older));
  const local: SetupToolContext = { ...context, environment: { HOME: home, SHELL: "/bin/zsh" } };
  const read = (name: string) => readFile(join(home, name), "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  let installed = false;
  const runtime: SetupToolRuntime = {
    resolve: async () => {
      const found: string[] = [];
      for (const name of [".zprofile", ".zshrc"]) {
        for (const match of (await read(name) ?? "").matchAll(/^export PATH='([^']*)':"\$PATH"$/gmu)) found.unshift(match[1]!);
      }
      return join(found.find((directory) => directory === older || directory === tools) ?? older, "herdr");
    },
    version: (path) => Promise.resolve(path.startsWith(older) ? "herdr 0.9.1" : versions.herdr),
    install: () => { installed = true; return exposeToolDirectory(local, tools); },
    installedHerdr: () => Promise.resolve(installed ? join(tools, "herdr") : undefined),
    herdrDirectoryExposed: (directory) => toolDirectoryExposed(local, directory),
  };
  const recordedLines = async () => (await readReceipt(receiptPath(local.environment, "darwin")!))?.entries.filter((entry) => entry.kind === "line").map((entry) => entry.text) ?? [];
  return { local, runtime, older, tools, read, recordedLines };
}

const OLDER_LAST = "export PATH='OLDER':\"$PATH\"\n";

for (const [label, zprofile] of [
  ["with its own lines and no final newline", "export KEPT=1\n# last line"],
  ["that is empty", ""],
  ["that setup had to create", undefined],
] as const) {
  void test(`a setup refused over an older herdr leaves a login profile ${label} as it was, and records no line`, POSIX_PROFILES, async (testContext) => {
    const login = await loginProfiles(testContext, { ...(zprofile === undefined ? {} : { zprofile }), zshrc: OLDER_LAST });
    const result = await installSetupTool("herdr", login.local, login.runtime);
    assert.equal(result.state, "conflicting");
    assert.match(result.reason, /^herdr 0\.9\.1 at .* comes before Cairn's herdr 0\.9\.5 at .* on PATH\. Remove or update it, or put .* ahead of it on PATH\.$/u);
    assert.equal(await login.read(".zprofile"), zprofile);
    assert.deepEqual(await login.recordedLines(), []);
  });
}

void test("a PATH line that was in the login profile before a refused setup stays", POSIX_PROFILES, async (testContext) => {
  const zprofile = "export PATH='TOOLS':\"$PATH\"\n";
  const login = await loginProfiles(testContext, { zprofile, zshrc: OLDER_LAST });
  const before = await login.read(".zprofile");
  assert.equal((await installSetupTool("herdr", login.local, login.runtime)).state, "conflicting");
  assert.equal(await login.read(".zprofile"), before);
});

void test("a setup that gets past the older herdr writes and records the PATH line", POSIX_PROFILES, async (testContext) => {
  const login = await loginProfiles(testContext, { zprofile: OLDER_LAST });
  assert.equal((await installSetupTool("herdr", login.local, login.runtime)).state, "done-and-ours");
  const line = `export PATH='${login.tools}':"$PATH"`;
  assert.equal(await login.read(".zprofile"), `export PATH='${login.older}':"$PATH"\n${line}\n`);
  assert.deepEqual(await login.recordedLines(), [line]);
});

/** The login runtime, with something done between setup writing its line and reading it back. */
const afterTheLine = (runtime: SetupToolRuntime, meddle: () => Promise<void>): SetupToolRuntime => ({
  ...runtime,
  install: async (tool) => { const takeBack = await runtime.install(tool); await meddle(); return takeBack; },
});

void test("a PATH line setup cannot take back is named with its file when the setup step is read back", POSIX_PROFILES, async (testContext) => {
  const login = await loginProfiles(testContext, { zshrc: OLDER_LAST });
  const profile = join(login.local.environment.HOME!, ".zprofile");
  const runtime = afterTheLine(login.runtime, () => appendFile(profile, "export LATER=1\n"));
  const step = createSetupToolSteps(() => ({ role: "host" as const, agents: [] }), "arm64", () => runtime)[0]!;
  const stepContext = { answers: {}, platform: "darwin" as const, environment: login.local.environment };
  const sentence = `Setup could not take its PATH line back from ${profile}; remove it by hand.`;
  await assert.rejects(step.action(stepContext, {}, context.signal), (error: Error) => error.message.endsWith(sentence));
  const reading = await step.check(stepContext, context.signal);
  assert.equal(reading.state, "conflicting");
  assert.ok(reading.reason.endsWith(sentence), reading.reason);
  assert.ok((await login.read(".zprofile"))?.endsWith("export LATER=1\n"));
});

void test("a receipt that cannot be rewritten does not ask for a PATH line that is gone to be removed", POSIX_PROFILES, async (testContext) => {
  const login = await loginProfiles(testContext, { zprofile: "export KEPT=1\n", zshrc: OLDER_LAST });
  const folder = dirname(receiptPath(login.local.environment, "darwin")!);
  testContext.after(() => chmod(folder, 0o700).catch((error: unknown) => error));
  const result = await installSetupTool("herdr", login.local, afterTheLine(login.runtime, () => chmod(folder, 0o500)));
  await chmod(folder, 0o700);
  assert.equal(await login.read(".zprofile"), "export KEPT=1\n");
  assert.equal((await login.recordedLines()).length, 1);
  assert.match(result.reason, /ahead of it on PATH\.$/u);
});
