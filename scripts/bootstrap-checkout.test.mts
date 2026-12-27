import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import test, { type TestContext } from "node:test";
import { fetchDownload, parseBootstrapArguments, prepareCheckout as runPrepareCheckout, selectCheckout as runSelectCheckout, type BootstrapOptions } from "./bootstrap-checkout.mts";
import { RELEASE_DOWNLOADS, archiveName, checksumLine, publicKeys } from "./archive-names.mts";
import { bootstrapOutput, nativeRun } from "./bootstrap-tools.mts";
import { loginShellAgent } from "../test-support/agent-cli.mts";

// Written out here rather than taken from the product, so a wrong resolver cannot also fix the expectation.
const TAR = process.platform === "win32" ? join(process.env.SystemRoot!, "System32", "tar.exe") : "tar";
const SYSTEM_POWERSHELL = process.platform === "win32" ? join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") : "powershell.exe";
import { installRecordPath, pruneAfterUpgrade, releaseProcessQuery } from "../packages/cli/src/release-link.ts";
import { GITHUB_HOST } from "../packages/contract/src/config.ts";
import { bootstrapRoot, readReceipt, receiptPath } from "../packages/contract/src/install-receipt.ts";
import { runUninstallCommand } from "../packages/cli/test/support/isolated-install-commands.mts";
import { ABSENT_DOCKER } from "../packages/cli/test/support/fake-docker.mts";
import { restoreHostState, saveHostState } from "../packages/cli/src/host-state.ts";
import { refreshWindowsHostLauncher } from "../packages/cli/src/windows-host-launcher.ts";

import { SCRIPT_TEST_HANG_CEILING_MILLISECONDS } from "./test-hang-ceiling.mts";

const roots: string[] = [];

test.after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function temporary(): string { const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-checkout-"))); roots.push(root); return root; }

function git(checkout: string, ...argumentsList: string[]): string {
  return execFileSync("git", ["-C", checkout, ...argumentsList], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).trim();
}

function repository(): { home: string; checkout: string; tools: string } {
  const home = temporary();
  const checkout = join(home, "existing source");
  mkdirSync(checkout);
  git(checkout, "init", "--initial-branch=main");
  git(checkout, "remote", "add", "origin", "https://github.com/trig-point/cairn.git");
  writeFileSync(join(checkout, ".gitignore"), "node_modules/\npackages/*/dist/\n");
  writeFileSync(join(checkout, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  git(checkout, "add", ".");
  git(checkout, "-c", "user.name=Cairn Test", "-c", "user.email=test@example.test", "commit", "-m", "initial");
  const tools = join(home, "tools"); mkdirSync(tools);
  return { home, checkout, tools };
}

async function packArchive(checkout: string, head: string, stage: string, sourceSha = head): Promise<void> {
  const name = `cairn-${head}.tar.gz`, root = `cairn-${head}`;
  cpSync(checkout, join(stage, root), { recursive: true, filter: path => !path.includes(`${sep}.git`) });
  writeFileSync(join(stage, root, "SOURCE_SHA.txt"), `${sourceSha}\n`);
  assert.equal((await nativeRun(new AbortController().signal)(TAR, ["-czf", join(stage, name), "-C", stage, root])).code, 0);
  rmSync(join(stage, root), { recursive: true });
  writeFileSync(join(stage, `${name}.sha256`), `${createHash("sha256").update(readFileSync(join(stage, name))).digest("hex")}  ${name}\n`);
}

/** A loopback HTTP server for `directory`: a file is 200, a folder 500, anything else 404. */
async function serve(context: TestContext, directory: string): Promise<string> {
  const server = createServer((request, response) => {
    const path = join(directory, new URL(request.url ?? "/", "http://127.0.0.1").pathname), found = statSync(path, { throwIfNoEntry: false });
    response.writeHead(found === undefined ? 404 : found.isFile() ? 200 : 500).end(found?.isFile() === true ? readFileSync(path) : "");
  });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  context.after(() => { server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const FIXTURE_DOWNLOADS = "https://127.0.0.1:8443";
type TestOptions = BootstrapOptions | Omit<BootstrapOptions, "launcherOnly" | "downloads">;
const withDownloads = (options: TestOptions): BootstrapOptions => "launcherOnly" in options || "downloads" in options ? options : { ...options, downloads: FIXTURE_DOWNLOADS };

/** Packs the checkout as whichever commit the fixture's own download base is asked for; other bases go to the network. */
function fixtureFetch(checkout: string, served: string, calls: string[][]) {
  return async (url: URL, options: RequestInit): Promise<Response> => {
    if (url.origin !== FIXTURE_DOWNLOADS) return fetch(url, options);
    calls.push(["download", url.pathname]);
    const path = join(served, url.pathname), release = /cairn-([0-9a-f]{40})/u.exec(url.pathname)![1]!;
    // The checksum is asked for first, and a second packing has other bytes.
    if (path.endsWith(".sha256")) await packArchive(checkout, release, dirname(path));
    return new Response(readFileSync(path));
  };
}

function selectCheckout(runtime: Parameters<typeof runSelectCheckout>[0], options: TestOptions) { return runSelectCheckout(runtime, withDownloads(options)); }

function fixture(binaryText = "console.log(JSON.stringify(process.argv.slice(2)));", onBuild: (checkout: string) => void = () => {}, options: { legacy?: boolean; finalize?: string } = {}) {
  const paths = repository();
  const calls: string[][] = [], commandPaths = new Map<string, string>();
  const controller = new AbortController();
  const real = nativeRun(controller.signal);
  mkdirSync(join(paths.checkout, "node_modules"), { recursive: true });
  writeFileSync(join(paths.checkout, "node_modules", ".modules.yaml"), "layoutVersion: 5\n");
  const binary = join(paths.checkout, "packages", "cli", "dist", "bin.js");
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, `if(process.argv[2]==='--help'){console.log('usage: cairn setup');}${options.legacy ? "" : `
  else if (process.argv[2] === 'setup' && process.argv[3] === '--help') { console.log('cairn-bootstrap-deferred-launcher-v1'); }
  else if (process.env.CAIRN_BOOTSTRAP_DEFER_LAUNCHER === 'published') { ${options.finalize ?? ""} }`}
  else{${binaryText}}\n`);
  mkdirSync(join(paths.checkout, "packages", "connector", "dist"), { recursive: true });
  writeFileSync(join(paths.checkout, "packages", "connector", "dist", "bin.js"), `console.log(JSON.stringify({entry:process.argv[1],args:process.argv.slice(2)}));${binaryText}\n`);
  const head = git(paths.checkout, "rev-parse", "HEAD");
  writeFileSync(join(paths.checkout, "SOURCE_SHA.txt"), `${head}\n`);
  onBuild(paths.checkout);
  const runtime = { ...paths, source: paths.checkout, platform: process.platform, node: process.execPath, say: (): void => {},
    environment: { HOME: paths.home, LOCALAPPDATA: paths.home },
    fetch: fixtureFetch(paths.checkout, join(paths.home, "fixture downloads"), calls),
    run: async (command: string, argumentsList: string[], interactive = false, timeout?: number, cwd?: string, environment?: NodeJS.ProcessEnv) => {
      calls.push([command, ...argumentsList]);
      if (interactive) assert.ok(argumentsList.includes("setup"));
      if (/powershell/iu.test(command) && argumentsList.includes("-Command")) {
        assert.equal(command, SYSTEM_POWERSHELL, "the bootstrap starts the System32 Windows PowerShell");
        return { code: 0, output: [...argumentsList.at(-1)!.matchAll(/Get-Command ([\w.-]+)/gu)].map(([, name]) => commandPaths.get(name!) ?? join(dirname(paths.tools), "bin", name!)).join("\r\n") };
      }
      return real(command, argumentsList, false, timeout, cwd, environment);
    } };
  return { runtime, calls, controller, commandPaths };
}

async function prepareCheckout(runtime: Parameters<typeof runPrepareCheckout>[0], options: TestOptions) {
  const { home, platform } = runtime;
  assert.ok(roots.includes(home), "prepareCheckout requires a fixture home");
  if (platform !== "win32") {
    assert.equal(process.env.HOME, home, "prepareCheckout must isolate HOME before profile writes");
    const dotdir = relative(home, resolve(home, process.env.ZDOTDIR ?? "."));
    assert.ok(dotdir !== ".." && !dotdir.startsWith(`..${sep}`) && !isAbsolute(dotdir), "prepareCheckout must isolate ZDOTDIR");
  }
  return runPrepareCheckout(runtime, withDownloads(options));
}

function artifactFixture(context: TestContext, onBuild: (checkout: string) => void, binaryText?: string, options?: Parameters<typeof fixture>[2]) {
  const base = fixture(binaryText, onBuild, options);
  const previous = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR, SHELL: process.env.SHELL };
  Object.assign(process.env, { HOME: base.runtime.home, ZDOTDIR: base.runtime.home, SHELL: "/bin/bash" });
  context.after(() => {
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
  return base;
}

void test("archive install records its tree, skips pnpm, tolerates source changes and checks the binary", async (context) => {
  const ownerPath = "packages/critic-harness/dist/credential-owner.mjs";
  const { runtime, calls } = artifactFixture(context, checkout => {
    mkdirSync(dirname(join(checkout, ownerPath)), { recursive: true });
    writeFileSync(join(checkout, ownerPath), "console.log('credential owner');\n");
  });
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  const record = JSON.parse(readFileSync(join(runtime.tools, "checkout.json"), "utf8")) as { checkout: string };
  assert.equal(existsSync(join(record.checkout, ".git")), false);
  assert.equal(calls.some(call => call.some(argument => /pnpm|corepack|clone/u.test(argument))), false);
  writeFileSync(join(runtime.checkout, "pnpm-lock.yaml"), "locally edited");
  git(runtime.checkout, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "another commit");
  const launcher = join(runtime.platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local/bin"), "cairn.mjs"), run = nativeRun(new AbortController().signal);
  assert.equal((await run(runtime.node, [launcher, "setup"])).code, 0);
  const connector = join(record.checkout, "packages/connector/dist/bin.js"), restart = await run(runtime.node, [join(dirname(launcher), "cairn-connector.mjs"), "restart", "two words"]);
  assert.equal(restart.code, 0);
  assert.deepEqual(restart.output.trim().split("\n"), [JSON.stringify({ entry: connector, args: ["restart", "two words"] }), JSON.stringify(["restart", "two words"])]);
  const ownerLauncher = join(dirname(launcher), "cairn-review-credential-owner.mjs");
  if (runtime.platform === "darwin" || runtime.platform === "linux") {
    assert.equal((await run(runtime.node, [ownerLauncher])).output.trim(), "credential owner");
  } else if (runtime.platform === "win32") {
    const ownerShim = join(dirname(launcher), "cairn-review-credential-owner.cmd");
    assert.match(readFileSync(ownerShim, "utf8"), /node\.exe.*cairn-review-credential-owner\.mjs/iu);
    assert.equal((await run(runtime.node, [ownerLauncher])).output.trim(), "credential owner");
  } else {
    assert.equal(existsSync(ownerLauncher), false);
  }
  writeFileSync(join(record.checkout, "packages/cli/dist/bin.js"), "console.log('changed');");
  writeFileSync(connector, "console.log('changed');");
  const refused = await run(runtime.node, [launcher, "setup"]);
  assert.equal(refused.code, 1); assert.match(refused.output, /Installed binary changed/u);
  assert.match((await run(runtime.node, [join(dirname(launcher), "cairn-connector.mjs"), "restart"])).output, /^cairn-connector: Installed binary changed/u);
  const receipt = await readReceipt(receiptPath(runtime.environment, runtime.platform)!);
  assert.ok(receipt?.entries.some(entry => entry.kind === "folder" && entry.path === record.checkout));
});

void test("after a failed host update went back, the next release installs its commands again", async (context) => {
  const ownerPath = "packages/critic-harness/dist/credential-owner.mjs";
  const { runtime } = artifactFixture(context, checkout => {
    mkdirSync(dirname(join(checkout, ownerPath)), { recursive: true });
    writeFileSync(join(checkout, ownerPath), "console.log('credential owner');\n");
  });
  const commands = runtime.platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local", "bin");
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  const published = () => Object.fromEntries([...fs.readdirSync(commands).map(name => join(commands, name)), join(runtime.tools, "launcher.json"), join(runtime.tools, "checkout.json")].map(path => [path, readFileSync(path, "utf8")]));
  const before = published(), lines: string[] = [], set = join(temporary(), "saved set");
  const output = { print: (line: string) => { lines.push(line); }, warn: (line: string) => { lines.push(line); } };
  const host = { system: undefined, program: "cairn", output, machine: { nodeId: "host-a", computer: "computer-a" },
    paths: { fleetStatePath: join(runtime.home, "state", "fleet-revocation.json"), roots: { launcher: dirname(runtime.tools), commands } } };
  mkdirSync(join(runtime.home, "state"));
  assert.equal(await saveHostState(host, set), 0, lines.join("\n"));
  git(runtime.checkout, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "the next release");
  writeFileSync(join(runtime.checkout, "SOURCE_SHA.txt"), `${git(runtime.checkout, "rev-parse", "HEAD")}\n`);
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  assert.notDeepEqual(published(), before);
  assert.equal(await restoreHostState(host, set), 0, lines.join("\n"));
  assert.deepEqual(published(), before);
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0, "the next release finds only commands it owns");
});

void test("Windows bootstrap starts setup with the release read capacity", async (context) => {
  const { runtime } = artifactFixture(context, () => {}, "process.exitCode = process.env.UV_THREADPOOL_SIZE === '32' ? 0 : 4;");
  const gitExecutable = (await runtime.run(process.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).output.trim().split(/\r?\n/u)[0]!;
  const run: typeof runtime.run = (command, args, interactive, timeout, cwd, environment) =>
    runtime.run(command, args, interactive, timeout, cwd, { UV_THREADPOOL_SIZE: "1", ...environment });
  assert.equal(await prepareCheckout({ ...runtime, platform: "win32", git: gitExecutable, run }, { setupArguments: [] }), 0);
});

void test("a retained archive with a strict setup parser installs without newer setup flags", async context => {
  const { runtime } = artifactFixture(context, () => {}, `
    const { parseArgs } = require('node:util');
    const { values } = parseArgs({ args: process.argv.slice(3), strict: true,
      options: { help: { type: 'boolean' }, join: { type: 'string' }, 'print-admit-line': { type: 'boolean' } } });
    if (!values.help && !values['print-admit-line']) {
      if (values.join !== ${JSON.stringify(process.platform === "win32" ? "fixture join line" : undefined) ?? "undefined"}) process.exit(2);
      const fs = require('node:fs'), path = require('node:path');
      const state = path.join(process.env.HOME, '.local', 'state', 'cairn');
      fs.mkdirSync(state, { recursive: true });
      fs.writeFileSync(path.join(state, 'setup-parts.json'), JSON.stringify({ version: 1, parts: { agents: { finishedAt: new Date().toISOString(), build: '9'.repeat(40) } } }));
    }
  `, { legacy: true });
  const ref = "9".repeat(40);
  const run: typeof runtime.run = (command, args, interactive, timeout, cwd, environment) =>
    runtime.run(command, args, interactive, timeout, cwd, { ...runtime.environment, ...environment });
  const installer = process.platform === "win32" ? { ...runtime, run, setupRole: "member" as const } : { ...runtime, run, platform: "darwin", setupRole: "host" as const };
  const setupArguments = process.platform === "win32" ? ["--join", "fixture join line"] : [];
  assert.equal(await prepareCheckout(installer, { ref, setupArguments }), 0);
  const recordPath = join(runtime.tools, "checkout.json");
  const published = readFileSync(recordPath, "utf8");
  assert.equal((JSON.parse(published) as { head: string }).head, ref);
  assert.equal(await prepareCheckout(installer, { ref, setupArguments: [...setupArguments, "--print-admit-line"] }), 3);
  assert.equal(readFileSync(recordPath, "utf8"), published);
});

void test("legacy Windows setup refuses hosts and member inputs that can select a host before starting setup", { skip: process.platform !== "win32" }, async context => {
  const { runtime, calls } = artifactFixture(context, () => {});
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  const files = [join(runtime.home, "bin", "cairn.mjs"), ...["launcher.json", "checkout.json"].map(name => join(runtime.tools, name))];
  const before = files.map(path => readFileSync(path, "utf8"));
  writeFileSync(join(runtime.checkout, "packages/cli/dist/bin.js"), `
    if (process.argv.includes('--help')) console.log('cairn setup');
    else for (const path of ${JSON.stringify(files)}) require('node:fs').writeFileSync(path, 'early launcher write');
  `);
  const answers = join(runtime.home, "answers.json");
  writeFileSync(answers, JSON.stringify({ answers: { role: "host" }, confirmed: true }));
  const ref = "7".repeat(40);
  for (const [setupRole, setupArguments, message] of [
    ["host", [], /Rerun install\.ps1 with a newer release/u],
    ["member", [], /with --join and omit --answers/u],
    ["member", ["--join", "fixture join line", "--answers", answers], /with --join and omit --answers/u],
  ] as const) {
    calls.length = 0;
    await assert.rejects(prepareCheckout({ ...runtime, setupRole }, { ref, setupArguments: [...setupArguments] }), message);
    assert.equal(calls.some(call => call.includes("setup") && !call.includes("--help")), false);
    assert.deepEqual(files.map(path => readFileSync(path, "utf8")), before);
  }
});

void test("bootstrap forwards Herdr restart consent, the admit-line request and saved-answer confirmation to the staged CLI", async context => {
  const { runtime, calls } = artifactFixture(context, () => {});
  const ref = "8".repeat(40);
  for (const flag of ["--restart-herdr", "--print-admit-line", "--confirm-saved-answers"]) {
    const options = parseBootstrapArguments(["--ref", ref, flag], FIXTURE_DOWNLOADS);
    assert.equal(await prepareCheckout(runtime, options), 0);
    assert.ok(calls.some(call => call.at(-1) === flag && call.at(-2) === "setup" && call[2]?.includes(ref)));
  }
});

void test("a confirmed update hands setup neither a choice nor a join line", { skip: process.platform !== "darwin", timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS }, async context => {
  const { runtime, controller } = artifactFixture(context, () => {},
    "console.log(JSON.stringify([process.argv.slice(2), process.env.CAIRN_SETUP_SELECTION ?? null])); process.exitCode = 19;");
  const ref = "8".repeat(40);
  const downloads = join(runtime.home, "downloads");
  const release = dirname(join(downloads, publicKeys(ref).archive));
  mkdirSync(release, { recursive: true });
  await packArchive(runtime.checkout, ref, release);
  const baseUrl = await serve(context, downloads);
  const root = runtime.home, config = join(root, "config");
  mkdirSync(join(bootstrapRoot({ HOME: root }, process.platform)!, "tools"), { recursive: true });
  mkdirSync(join(config, "cairn"), { recursive: true });
  writeFileSync(join(config, "cairn", "setup-answers.json"), JSON.stringify({ role: "member", nodeId: "member", agents: ["codex"],
    destination: { modelGatewayMachine: null } }), { mode: 0o600 });
  const agent = await loginShellAgent(root, "codex", "console.log('codex-cli 99.0.0')");
  const result = await nativeRun(controller.signal)(runtime.node, [resolve("scripts/bootstrap-tools.mts"), "--ref", ref, "--downloads", baseUrl, "--confirm-saved-answers"],
    false, SCRIPT_TEST_HANG_CEILING_MILLISECONDS, root, { ...agent.environment, PATH: `${root}:/usr/bin:/bin`, XDG_CONFIG_HOME: config, XDG_STATE_HOME: join(root, "state") });
  assert.equal(result.code, 19, result.output);
  assert.match(result.output, /\[\["setup","--confirm-saved-answers"\],null\]/u);
});

void test("Windows bootstrap finalizes the host release only after publishing the new launcher", { skip: process.platform !== "win32" }, async context => {
  const { runtime } = artifactFixture(context, () => {}, undefined, { finalize: `
      const { readFileSync } = require('node:fs');
      const { join } = require('node:path');
      const launcher = readFileSync(join(process.env.LOCALAPPDATA, 'bin', 'cairn.mjs'), 'utf8');
      process.exitCode = launcher.includes('cairn-' + '8'.repeat(40)) ? 19 : 1;
  ` });
  const run: typeof runtime.run = (command, args, interactive, timeout, cwd, environment) =>
    runtime.run(command, args, interactive, timeout, cwd, { ...runtime.environment, ...environment });
  await assert.rejects(prepareCheckout({ ...runtime, run }, { ref: "8".repeat(40), setupArguments: [] }), /launcher release.*19/iu);
});

async function assertPartialInstallHint(
  runtime: Parameters<typeof prepareCheckout>[0], options: Parameters<typeof prepareCheckout>[1],
  released: string, hints: string[],
): Promise<void> {
  assert.deepEqual(hints, []);
  const recordPath = installRecordPath(runtime.environment, runtime.home);
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileSync(recordPath, JSON.stringify({ version: 1, services: {}, pendingRestarts: [], tunnelDigest: null }));
  assert.equal(await prepareCheckout(runtime, options), 1);
  const entry = join(released, "packages", "cli", "dist", "bin.js");
  const command = `${runtime.platform === "win32" ? "& " : ""}'${runtime.node}' --disable-warning=ExperimentalWarning '${entry}' uninstall`;
  assert.deepEqual(hints, [`To remove this partial install, run:\n${command}\n`]);
  if (runtime.platform === "darwin") {
    const result = await nativeRun(new AbortController().signal)("/bin/sh", ["-c", command]);
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.output), { entry, cwd: process.cwd(), args: ["uninstall"] });
  }
}

for (const platform of process.platform === "win32" ? ["win32"] : ["darwin", "win32"]) {
  for (const outcome of ["upgrade refusal", "upgrade throw", "fresh refusal", "upgrade success"]) {
    void test(`bootstrap preserves launcher publication order on ${platform}: ${outcome}`, async (context) => {
      const { runtime: fixtureRuntime, calls } = artifactFixture(context, () => {});
      const gitPath = (await fixtureRuntime.run(process.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).output.trim().split(/\r?\n/u)[0]!;
      const runtime = { ...fixtureRuntime, git: gitPath };
      const bin = platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local", "bin");
      const suffix = platform === "win32" ? ".cmd" : "";
      const paths = ["cairn", "cairn-connector"].flatMap(name => [join(bin, name + suffix), join(bin, `${name}.mjs`)]);
      const record = join(runtime.tools, "checkout.json"), manifest = join(runtime.tools, "launcher.json");
      const watched = [...paths, record, manifest];
      const snapshot = () => watched.map(path => existsSync(path) ? readFileSync(path) : undefined);
      const receipt = receiptPath(runtime.environment, platform as NodeJS.Platform)!;
      const completedRuns = async () => (await readReceipt(receipt))?.runs.filter(run => run.writer === "bootstrap" && run.ended).length ?? 0;
      const options = { setupArguments: ["--join", "member payload"] };
      if (outcome !== "fresh refusal") {
        assert.equal(await prepareCheckout({ ...runtime, platform }, options), 0);
        assert.ok(snapshot().every(bytes => Buffer.isBuffer(bytes)));
      }
      const before = snapshot();
      const previousCompletions = await completedRuns();
      git(runtime.checkout, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "new release");
      const head = git(runtime.checkout, "rev-parse", "HEAD");
      const released = join(realpathSync(runtime.tools), "releases", `cairn-${head}`);
      writeFileSync(join(runtime.checkout, "packages/cli/dist/bin.js"), `
if (process.argv[2] === '--help') console.log('usage: cairn setup');
else if (process.argv[3] === '--help') console.log('cairn-bootstrap-deferred-launcher-v1');
else if (process.env.CAIRN_BOOTSTRAP_DEFER_LAUNCHER !== 'published') {
  console.log(JSON.stringify({ entry: process.argv[1], cwd: process.cwd(), args: process.argv.slice(2) }));
  ${outcome.endsWith("refusal") ? "if (process.argv[2] === 'setup') { console.log('herdr-change-needs-herdr-track'); process.exitCode = 1; }" : ""}
}`);
      calls.length = 0;
      const hints: string[] = [];
      let duringSetup: ReturnType<typeof snapshot> | undefined;
      let received: string[] | undefined;
      const run: typeof runtime.run = async (...parameters) => {
        if (!parameters[2]) return runtime.run(...parameters);
        duringSetup = snapshot();
        if (outcome === "upgrade throw") throw new Error("setup launch failed");
        const result = await runtime.run(...parameters);
        const reading = JSON.parse(result.output.trim().split(/\r?\n/u)[0]!) as { entry: string; cwd: string; args: string[] };
        assert.equal(reading.entry, join(released, "packages", "cli", "dist", "bin.js"));
        assert.equal(reading.cwd, released);
        received = reading.args;
        if (outcome.endsWith("refusal")) assert.match(result.output, /herdr-change-needs-herdr-track/u);
        if (outcome === "fresh refusal") rmSync(receipt, { force: true });
        return result;
      };
      const stagedRuntime = { ...runtime, platform, run, print: (text: string) => hints.push(text) };
      const pending = prepareCheckout(stagedRuntime, { ...options, ref: head });
      if (outcome === "upgrade throw") await assert.rejects(pending, /setup launch failed/u);
      else assert.equal(await pending, outcome.endsWith("refusal") ? 1 : 0);
      assert.ok(duringSetup, "setup was invoked");
      const after = snapshot();
      for (const [index, path] of watched.entries()) {
        const bytes = before[index];
        const unchanged = (current: Buffer | undefined) => bytes === undefined ? current === undefined : current !== undefined && bytes.equals(current);
        assert.ok(unchanged(duringSetup[index]), `${path} changed before setup`);
        if (outcome !== "upgrade success") assert.ok(unchanged(after[index]), `${path} changed on setup failure`);
      }
      if (outcome !== "upgrade throw") assert.deepEqual(received, ["setup", ...options.setupArguments]);
      const pathProof = calls.some(call => call.some(argument => argument.includes(platform === "win32" ? "Get-Command cairn.cmd" : "command -v cairn)")));
      if (outcome !== "upgrade success") {
        assert.equal(pathProof, false);
        assert.equal(await completedRuns(), previousCompletions);
        if (outcome === "fresh refusal") {
          await assertPartialInstallHint(stagedRuntime, { ...options, ref: head }, released, hints);
        } else {
          assert.deepEqual(hints, []);
        }
        return;
      }
      assert.deepEqual(hints, []);
      assert.equal((JSON.parse(readFileSync(record, "utf8")) as { head: string }).head, head);
      const ownership = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, string[]>;
      for (const path of paths) {
        const bytes = readFileSync(path);
        assert.ok(ownership[path]?.includes(createHash("sha256").update(bytes).digest("hex")), path);
        if (path.endsWith(".mjs")) assert.match(bytes.toString(), new RegExp(head, "u"));
      }
      assert.equal(pathProof, true);
      assert.ok(await completedRuns() > 0);
    });
  }
}

void test("Windows bootstrap retries a verified release that setup already made current", { skip: process.platform !== "win32" }, async context => {
  const { runtime, calls } = artifactFixture(context, () => {});
  const options = { setupArguments: [] };
  const refuse: typeof runtime.run = (...parameters) => {
    if (!parameters[2]) return runtime.run(...parameters);
    symlinkSync(parameters[4]!, join(runtime.tools, "releases", "current"), "junction");
    return Promise.resolve({ code: 1, output: "MCP registration failed" });
  };
  assert.equal(await prepareCheckout({ ...runtime, run: refuse }, options), 1);
  assert.equal(existsSync(join(runtime.tools, "checkout.json")), false);
  calls.length = 0;
  assert.equal(await prepareCheckout(runtime, options), 0);
  assert.equal(calls.some(call => call.includes("download")), false);
  assert.ok(existsSync(join(runtime.tools, "checkout.json")));
});

void test("archive stages announce their start in order and log each duration", async () => {
  for (const platform of ["darwin", "win32"]) {
    const readings = [0, 11, 11, 33, 33, 66, 66, 110];
    const { runtime } = fixture(), lines: string[] = [];
    const head = git(runtime.checkout, "rev-parse", "HEAD");
    await selectCheckout({ ...runtime, platform, now: () => readings.shift()!, say: line => lines.push(line), log: (line: string) => lines.push(line),
      fetch: (url, options) => {
        assert.equal(lines.at(-1), `Downloading Cairn ${head.slice(0, 8)}.`);
        return runtime.fetch(url, options);
      },
      run: async (...argumentsList: Parameters<typeof runtime.run>) => {
        const [program, commandArguments] = argumentsList;
        if (program === TAR) assert.equal(lines.at(-1), "Unpacking.");
        if (commandArguments.includes("--help")) assert.equal(lines.at(-1), "Checking the build. This takes about a minute.");
        return runtime.run(...argumentsList);
      } },
      { setupArguments: [] });
    assert.deepEqual(lines.filter(line => !line.startsWith("[timing]")), [
      `Downloading Cairn ${head.slice(0, 8)}.`, "Checking the download.", "Unpacking.", "Checking the build. This takes about a minute.", `Cairn commit: ${head}`,
    ]);
    assert.equal(lines.length, 9);
    for (const [index, label] of ["download", "checksum", "unpack", "build verification"].entries()) {
      assert.match(lines[index * 2 + 1]!, new RegExp(`^\\[timing\\] \\S+ exit=0 ms=${[11, 22, 33, 44][index]} bootstrap ${label}$`, "u"));
    }
  }
});

function firstHelpRuntime(readyAfter: number) {
  const { runtime } = fixture();
  const lines: string[] = [];
  let elapsed = 0;
  const timeoutMessage = `${runtime.node} could not finish (timeout). Cannot verify child processes: 1234`;
  return { lines, timeoutMessage, runtime: { ...runtime, now: () => elapsed, log: (line: string) => lines.push(line),
    run: async (...argumentsList: Parameters<typeof runtime.run>) => {
      const [program, commandArguments, , timeout] = argumentsList;
      if (program !== runtime.node || commandArguments[1] !== "--help") return runtime.run(...argumentsList);
      assert.ok(timeout !== undefined, "first help must have a deadline");
      elapsed += Math.min(readyAfter, timeout);
      if (elapsed < readyAfter) throw new Error(timeoutMessage);
      return { code: 0, output: "usage: cairn setup" };
    } } };
}

void test("archive build check accepts first help after 30 seconds", async () => {
  const { runtime, lines } = firstHelpRuntime(45_000);
  const { checkout } = await selectCheckout(runtime, { setupArguments: [] });
  assert.ok(existsSync(join(checkout, "packages", "cli", "dist", "bin.js")));
  assert.match(lines.at(-1)!, /exit=0 ms=45000 bootstrap build verification$/u);
});

void test("archive build check reports the timeout after five minutes", async () => {
  const { runtime, lines, timeoutMessage } = firstHelpRuntime(Infinity);
  await assert.rejects(selectCheckout(runtime, { setupArguments: [] }), { message: timeoutMessage });
  assert.match(lines.at(-1)!, /exit=error ms=300000 bootstrap build verification$/u);
  assert.equal(existsSync(join(runtime.tools, "releases")), false);
});

void test("terminal bootstrap writes every archive stage duration to its named state log", async context => {
  for (const platform of ["darwin", "win32"] as const) {
    const { runtime } = fixture(), screen: string[] = [];
    const environment = platform === "win32" ? { HOME: "", USERPROFILE: runtime.home } : { HOME: runtime.home, XDG_STATE_HOME: join(runtime.home, "state") };
    const output = await bootstrapOutput(environment, { isTTY: true, write: (text: string) => { screen.push(text); } }, platform);
    const head = git(runtime.checkout, "rev-parse", "HEAD"), served = join(runtime.home, "served");
    mkdirSync(join(served, `build-${head}`), { recursive: true });
    await packArchive(runtime.checkout, head, join(served, `build-${head}`));
    const downloads = await serve(context, served);
    const readings = [0, 11, 11, 33, 33, 66, 66, 110];
    await selectCheckout({ ...runtime, ...output, platform, now: () => readings.shift()! }, { setupArguments: [], downloads });
    const notices = screen.filter(line => line.startsWith("Bootstrap log: "));
    assert.equal(notices.length, 1);
    const path = notices[0]!.slice("Bootstrap log: ".length).trim();
    assert.equal(dirname(path), platform === "win32" ? join(runtime.home, "AppData", "Local", "Cairn", "logs") : join(runtime.home, ".local", "share", "cairn", "logs"));
    assert.equal(existsSync(join(runtime.home, "state")), false);
    const receipt = await readReceipt(receiptPath(environment, platform)!);
    assert.ok(receipt?.entries.some(entry => entry.kind === "folder" && entry.path === dirname(path) && entry.ownership === "created"));
    assert.ok(receipt?.entries.some(entry => entry.kind === "file" && entry.path === path && entry.ownership === "created"));
    const lines = readFileSync(path, "utf8").trim().split("\n");
    assert.equal(lines.length, 4);
    for (const [index, label] of ["download", "checksum", "unpack", "build verification"].entries()) {
      assert.match(lines[index]!, new RegExp(`^\\[timing\\] \\S+ exit=0 ms=${[11, 22, 33, 44][index]} bootstrap ${label}$`, "u"));
    }
    assert.equal(screen.some(line => line.includes("[timing]")), false);
  }
});

void test("normal bootstrap preserves release-deploy launcher ownership", async (context) => {
  const { runtime, calls } = artifactFixture(context, () => {});
  const record = JSON.stringify({ owner: "cairn-bootstrap", mode: "launcher-only", checkout: runtime.checkout, head: "", lock: "", modules: "", binary: "", artifacts: "" });
  writeFileSync(join(runtime.tools, "checkout.json"), record);
  await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), /Launcher belongs to a release deploy/u);
  assert.equal(readFileSync(join(runtime.tools, "checkout.json"), "utf8"), record);
  assert.equal(calls.some(call => call.includes("download")), false);
});

void test("archive install replaces a leftover tree without a record and refuses a symlink", async (context) => {
  const { runtime } = artifactFixture(context, () => {});
  const installed = await selectCheckout(runtime, { setupArguments: [] });
  rmSync(receiptPath(runtime.environment, runtime.platform)!);
  writeFileSync(join(installed.checkout, "packages/cli/dist/bin.js"), "leftover partial tree");
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  assert.equal((JSON.parse(readFileSync(join(runtime.tools, "checkout.json"), "utf8")) as { checkout: string }).checkout, installed.checkout);
  const target = join(runtime.home, "other"); mkdirSync(target);
  rmSync(installed.checkout, { recursive: true }); symlinkSync(target, installed.checkout, "junction");
  await assert.rejects(selectCheckout(runtime, { setupArguments: [] }), /Conflicting installed archive/u);
  assert.equal(existsSync(target), true);
});

void test("matching installed archive skips download while a mismatch downloads and verifies", async context => {
  const { runtime, calls } = artifactFixture(context, () => {});
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  calls.length = 0;
  const installed = await selectCheckout(runtime, { setupArguments: [] });
  assert.equal(calls.some(call => call.includes("download") || call.includes(TAR)), false);
  const binary = join(installed.checkout, "packages/cli/dist/bin.js"), expected = readFileSync(binary, "utf8");
  writeFileSync(binary, "changed install");
  calls.length = 0;
  await selectCheckout(runtime, { setupArguments: [] });
  assert.equal(calls.some(call => call.includes("download")), true);
  assert.equal(calls.some(call => call.includes(TAR)), true);
  assert.equal(calls.some(call => call.includes("--help")), true);
  assert.equal(readFileSync(binary, "utf8"), expected);
});

void test("archive replacement restores the old tree when publication fails", async context => {
  const { runtime } = artifactFixture(context, () => {});
  const installed = await selectCheckout(runtime, { setupArguments: [] });
  const binary = join(installed.checkout, "packages/cli/dist/bin.js");
  writeFileSync(binary, "previous install");
  const rename = fs.renameSync;
  context.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from).includes(".cairn-archive-") && String(to) === installed.checkout && basename(String(from)) !== "retired") throw new Error("publication failed");
    return rename(from, to);
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(selectCheckout(runtime, { setupArguments: [] }), /publication failed/u);
  assert.equal(readFileSync(binary, "utf8"), "previous install");
});

void test("launcher-only accepts a changed checkout and hashes its linked build without downloading or setup", { skip: process.platform === "win32" }, async (context) => {
  const { runtime, calls } = artifactFixture(context, checkout => {
    const dist = join(checkout, "packages/mcp/dist"); mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "bundle.mjs"), "export {};\n"); symlinkSync("bundle.mjs", join(dist, "server.mjs"));
  });
  const gitPath = (await runtime.run("/usr/bin/which", ["git"])).output.trim();
  const options = parseBootstrapArguments(["--launcher-only", runtime.checkout, "--node", runtime.node, "--git", gitPath]);
  assert.equal(await prepareCheckout(runtime, options), 0);
  const before = JSON.parse(readFileSync(join(runtime.tools, "checkout.json"), "utf8")) as { artifacts: string };
  git(runtime.checkout, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "changed checkout");
  assert.equal((await runtime.run(runtime.node, [join(runtime.home, ".local/bin/cairn.mjs"), "--version"])).code, 0);
  writeFileSync(join(runtime.checkout, "packages/mcp/dist/bundle.mjs"), "export const changed = true;\n");
  assert.equal(await prepareCheckout(runtime, options), 0);
  assert.notEqual((JSON.parse(readFileSync(join(runtime.tools, "checkout.json"), "utf8")) as { artifacts: string }).artifacts, before.artifacts);
  if (runtime.platform === "darwin" || runtime.platform === "linux") {
    const owner = join(runtime.checkout, "packages/critic-harness/dist/credential-owner.mjs");
    const launcher = join(runtime.home, ".local/bin/cairn-review-credential-owner");
    mkdirSync(dirname(owner), { recursive: true });
    writeFileSync(owner, "console.log('owner');\n");
    assert.equal(await prepareCheckout(runtime, options), 0);
    assert.ok(existsSync(launcher));
    rmSync(owner);
    assert.equal(await prepareCheckout(runtime, options), 0);
    assert.equal(existsSync(launcher), false);
    writeFileSync(owner, "console.log('owner');\n");
    assert.equal(await prepareCheckout(runtime, options), 0);
    assert.ok(existsSync(launcher));
  }
  assert.equal(calls.some(call => call.includes("download") || call.includes("setup")), false);
});

void test("Windows launcher refresh republishes and verifies the credential owner", { skip: process.platform !== "win32" }, async context => {
  const owner = "packages/critic-harness/dist/credential-owner.mjs";
  const { runtime } = artifactFixture(context, checkout => {
    mkdirSync(dirname(join(checkout, owner)), { recursive: true });
    writeFileSync(join(checkout, owner), "console.log('original owner');");
  });
  const gitPath = (await runtime.run("where.exe", ["git"])).output.trim().split(/\r?\n/u)[0]!;
  const options = parseBootstrapArguments(["--launcher-only", runtime.checkout, "--node", runtime.node, "--git", gitPath]);
  const launcher = join(dirname(runtime.tools), "bin", "cairn-review-credential-owner.mjs");
  assert.equal(await prepareCheckout(runtime, options), 0);
  assert.equal((await runtime.run(runtime.node, [launcher])).output.trim(), "original owner");
  writeFileSync(join(runtime.checkout, owner), "console.log('refreshed owner');");
  assert.equal((await runtime.run(runtime.node, [launcher])).code, 1);
  assert.equal(await prepareCheckout(runtime, options), 0);
  assert.equal((await runtime.run(runtime.node, [launcher])).output.trim(), "refreshed owner");
});

void test("an archive without the CLI or the connector stops before publishing an installed tree", async () => {
  for (const missing of ["cli", "connector"]) {
    const { runtime } = fixture();
    rmSync(join(runtime.checkout, `packages/${missing}/dist/bin.js`));
    await assert.rejects(selectCheckout(runtime, { setupArguments: [] }), /not verified/u);
    assert.equal(existsSync(join(runtime.tools, "releases")), false);
  }
});

void test("CLI-only records the command without replacing a legacy connector or running setup", { skip: process.platform === "win32" }, async context => {
  const { runtime, calls } = artifactFixture(context, () => {});
  const bin = join(runtime.home, ".local/bin"), connector = join(bin, "cairn-connector"), launcher = join(bin, "cairn");
  mkdirSync(bin, { recursive: true });
  writeFileSync(connector, "legacy");
  const head = git(runtime.checkout, "rev-parse", "HEAD"), served = join(runtime.home, "served", `build-${head}`);
  await packArchive(runtime.checkout, head, served);
  const options = parseBootstrapArguments(["--cli-only", "--ref", head], await serve(context, dirname(served)));
  const member = { ...runtime, tools: join(runtime.home, ".local/share/cairn/tools"), platform: "darwin",
    environment: { ...runtime.environment, XDG_CONFIG_HOME: join(runtime.home, ".config"), XDG_STATE_HOME: join(runtime.home, ".local/state") } };
  mkdirSync(member.tools, { recursive: true });
  assert.equal(await prepareCheckout(member, options), 0);
  assert.equal(calls.some(call => call.includes("setup")), false);
  const receipt = await readReceipt(receiptPath(runtime.environment, runtime.platform)!);
  assert.ok(receipt?.entries.some(entry => entry.kind === "file" && entry.path === launcher && entry.ownership === "created"));
  await context.test("same-ref CLI-only rerun keeps uninstall scoped to the CLI", async () => {
    await bootstrapOutput(member.environment, { write: () => {} }, "darwin", options.cliOnly);
    assert.equal(await prepareCheckout(member, options), 0);
    const output: string[] = [];
    assert.equal(await runUninstallCommand(["--yes"], { environment: member.environment, platform: "darwin", docker: ABSENT_DOCKER,
      discoverLaunchdLabels: () => assert.fail("CLI uninstall queried services"), print: line => output.push(line) }), 0, output.join("\n"));
    assert.equal(existsSync(launcher), false);
    assert.equal(readFileSync(connector, "utf8"), "legacy");
  });
});

void test("CLI-only checkout refuses an install record before touching tools", async context => {
  const { runtime, calls } = artifactFixture(context, () => {}), state = join(runtime.home, ".local/state/cairn");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "install-record.json"), "{}");
  await assert.rejects(prepareCheckout({ ...runtime, platform: "darwin" }, { cliOnly: true, setupArguments: [] }), /Cairn is already installed/u);
  assert.deepEqual(calls, []);
});

void test("CAI-3925: a public download reaches setup without the GitHub CLI, and a failed download, bad checksum or wrong commit keeps that release", async context => {
  const { runtime, calls } = artifactFixture(context, () => {}), served = join(runtime.home, "served"), downloads = await serve(context, served);
  const timings: string[] = [], logged = { ...runtime, log: (line: string) => timings.push(line) };
  const first = git(runtime.checkout, "rev-parse", "HEAD"); mkdirSync(join(served, `build-${first}`), { recursive: true });
  await packArchive(runtime.checkout, first, join(served, `build-${first}`));
  assert.equal(await prepareCheckout(runtime, { setupArguments: [], downloads }), 0);
  assert.equal(calls.some(call => /(^|[\\/])gh(\.exe)?$/u.test(call[0]!)), false);
  const selected = readFileSync(join(runtime.tools, "checkout.json"), "utf8");
  git(runtime.checkout, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "next");
  const next = git(runtime.checkout, "rev-parse", "HEAD"), stage = join(served, `build-${next}`), archive = join(stage, `cairn-${next}.tar.gz`);
  for (const [scenario, error] of [["missing", /^Error: No Cairn archive for this commit: http:.*\.sha256$/u], ["server error", /^Error: Cannot download http:.*\.tar\.gz: HTTP 500$/u],
    ["tampered", /^Error: Cairn archive checksum mismatch: expected [0-9a-f]{64}, got [0-9a-f]{64}\.$/u], ["malformed", /^Error: Cairn archive checksum file is malformed\.$/u],
    ["wrong commit", /^Error: Cairn archive commit does not match\.$/u]] as const) {
    rmSync(stage, { recursive: true, force: true }); mkdirSync(stage);
    if (scenario !== "missing") await packArchive(runtime.checkout, next, stage, scenario === "wrong commit" ? first : next);
    if (scenario === "server error") { rmSync(archive); mkdirSync(archive); }
    if (scenario === "tampered") { const bytes = readFileSync(archive); bytes[100] = bytes[100]! ^ 1; writeFileSync(archive, bytes); }
    if (scenario === "malformed") writeFileSync(`${archive}.sha256`, "not a checksum\n");
    calls.length = 0;
    timings.length = 0;
    await assert.rejects(selectCheckout(logged, { ref: next, setupArguments: [], downloads }), error, scenario);
    const failedStage = scenario === "wrong commit" ? "build verification" : ["tampered", "malformed"].includes(scenario) ? "checksum" : "download";
    assert.match(timings.at(-1)!, new RegExp(`exit=error ms=\\d+ bootstrap ${failedStage}$`, "u"));
    assert.equal(readFileSync(join(runtime.tools, "checkout.json"), "utf8"), selected, scenario);
    assert.equal(existsSync(join(runtime.tools, "releases", `cairn-${next}`)), false, scenario);
    assert.equal(calls.some(call => call[0] === TAR), scenario === "wrong commit", scenario);
  }
});

void test("public downloads follow HTTPS redirects and check the redirected archive before unpacking", async context => {
  const { runtime, calls } = artifactFixture(context, () => {});
  const ref = git(runtime.checkout, "rev-parse", "HEAD");
  const name = archiveName(ref);
  const downloads = "https://127.0.0.1:8443";
  const assetBase = "https://127.0.0.1:9443";
  const requests: string[] = [];
  const read = (input: URL, options: RequestInit): Promise<Response> => {
    assert.equal(options.redirect, "manual");
    requests.push(input.href);
    if (input.origin === downloads) return Promise.resolve(new Response(null, { status: 302, headers: { location: assetBase + input.pathname } }));
    assert.equal(input.origin, assetBase);
    return Promise.resolve(new Response(input.pathname.endsWith(".sha256") ? checksumLine(Buffer.from("expected"), name) : "tampered"));
  };
  await assert.rejects(selectCheckout({ ...runtime, fetch: read }, { ref, setupArguments: [], downloads }), /Cairn archive checksum mismatch/u);
  const path = `/build-${ref}/${name}`;
  assert.deepEqual(requests, [downloads + path + ".sha256", assetBase + path + ".sha256", downloads + path, assetBase + path]);
  assert.equal(calls.some(call => call[0] === TAR), false);
});

void test("a build is read from the shared pre-release, and one that is not there fails after one request", async () => {
  const { runtime } = fixture(), ref = git(runtime.checkout, "rev-parse", "HEAD"), served = join(runtime.home, "served"), requests: string[] = [];
  const name = archiveName(ref);
  mkdirSync(join(served, "builds"), { recursive: true });
  await packArchive(runtime.checkout, ref, join(served, "builds"));
  const read = (input: URL): Promise<Response> => {
    const key = input.href.slice(RELEASE_DOWNLOADS.length + 1), path = join(served, key);
    requests.push(key);
    return Promise.resolve(existsSync(path) ? new Response(readFileSync(path)) : new Response(null, { status: 404 }));
  };
  await selectCheckout({ ...runtime, fetch: read }, { ref, setupArguments: [], downloads: RELEASE_DOWNLOADS });
  assert.deepEqual(requests, [`builds/${name}.sha256`, `builds/${name}`]);
  const gone = "c".repeat(40), url = `${RELEASE_DOWNLOADS}/${publicKeys(gone, "builds").checksum}`;
  for (const [status, message] of [[404, `No Cairn archive for this commit: ${url}`], [500, `Cannot download ${url}: HTTP 500`]] as const) {
    const asked: string[] = [];
    const refuse = (input: URL): Promise<Response> => { asked.push(input.href); return Promise.resolve(new Response(null, { status })); };
    await assert.rejects(selectCheckout({ ...fixture().runtime, fetch: refuse }, { ref: gone, setupArguments: [], downloads: RELEASE_DOWNLOADS }), { message });
    assert.deepEqual(asked, [url]);
  }
});

void test("public downloads refuse redirects to non-loopback HTTP", async context => {
  const target = `http://${GITHUB_HOST}/archive`;
  const server = createServer((_request, response) => response.writeHead(302, { location: target }).end());
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  context.after(() => { server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/archive`;
  const read = (input: URL, options: RequestInit): Promise<Response> =>
    input.href === url ? fetch(input, options) : Promise.resolve(new Response("unexpected download"));
  await assert.rejects(fetchDownload(url, new AbortController().signal, read), { message: `Download redirect requires HTTPS: ${target}` });
});

void test("public downloads follow five HTTPS redirects and refuse the sixth", async () => {
  const origin = "https://127.0.0.1:8443";
  const requested: string[] = [];
  let lastRedirect = 5;
  const read = (input: URL): Promise<Response> => {
    requested.push(input.pathname);
    const hop = Number(input.pathname.slice(1));
    if (hop > lastRedirect) return Promise.resolve(new Response("archive"));
    return Promise.resolve(new Response(null, { status: 302, headers: { location: `/${hop + 1}` } }));
  };
  const signal = new AbortController().signal;
  await assert.rejects(fetchDownload(`${origin}/0`, signal, read), { message: `Download exceeded 5 redirects: ${origin}/6` });
  assert.deepEqual(requested, ["/0", "/1", "/2", "/3", "/4", "/5"]);
  lastRedirect = 4;
  assert.equal(await (await fetchDownload(`${origin}/0`, signal, read)).text(), "archive");
});

void test("bootstrap options reject missing, malformed, duplicated and unknown values", () => {
  assert.deepEqual(parseBootstrapArguments([], "https://127.0.0.1:8443"), { setupArguments: [], downloads: "https://127.0.0.1:8443" });
  assert.throws(() => parseBootstrapArguments([]), { message: "Source checkout: pass --downloads <url> or --ref <sha>." });
  for (const downloads of ["", "invalid", "https://user@127.0.0.1", "https://127.0.0.1?query=private"]) assert.throws(() => parseBootstrapArguments([], downloads));
  const ref = "a".repeat(40);
  assert.deepEqual(parseBootstrapArguments(["--ref", ref, "--join", "member payload", "--answers", "answers.json"]),
    { ref, setupArguments: ["--join", "member payload", "--answers", join(process.cwd(), "answers.json")], downloads: RELEASE_DOWNLOADS });
  assert.equal(parseBootstrapArguments(["--ref", ref], "https://127.0.0.1:8443").downloads, "https://127.0.0.1:8443");
  assert.deepEqual(parseBootstrapArguments(["--downloads", "https://127.0.0.1:8443/"]), { setupArguments: [], downloads: "https://127.0.0.1:8443" });
  assert.deepEqual(parseBootstrapArguments(["--ref", ref, "--downloads", "https://127.0.0.1:8443"]), { ref, setupArguments: [], downloads: "https://127.0.0.1:8443" });
  for (const values of [["--downloads", "http://downloads"], ["--downloads", "https://user@127.0.0.1"], ["--ref"], ["--ref", "main"], ["--join", ""], ["--answers", "--join"], ["--join", "one", "--join", "two"], ["--other", "value"],
    ...[["--git", process.execPath], ["--node", process.execPath], ["--node", ".", "--git", process.execPath], ["--node", process.execPath, "--git", "."]]
      .map((tools) => ["--launcher-only", process.cwd(), ...tools])]) {
    assert.throws(() => parseBootstrapArguments(values));
  }
});

void test("bootstrap forwards the Cloudflare token file as an absolute setup path", () => {
  assert.deepEqual(parseBootstrapArguments(["--cloudflare-token-file", "private/token"], "https://127.0.0.1:8443"),
    { setupArguments: ["--cloudflare-token-file", resolve("private/token")], downloads: "https://127.0.0.1:8443" });
  const caller = join(tmpdir(), "caller with spaces");
  assert.equal(parseBootstrapArguments(["--launcher-only", ".", "--node", process.execPath, "--git", process.execPath], undefined, caller).launcherOnly?.checkout, caller);
  assert.deepEqual(parseBootstrapArguments(["--answers", "answers.json", "--cloudflare-token-file", "private/token"], "https://127.0.0.1:8443", caller).setupArguments,
    ["--answers", join(caller, "answers.json"), "--cloudflare-token-file", join(caller, "private/token")]);
  for (const argumentsList of [["--cloudflare-token-file"], ["--cloudflare-token-file", "--answers"], ["--cloudflare-token-file", "first", "--cloudflare-token-file", "second"]]) {
    assert.throws(() => parseBootstrapArguments(argumentsList), /--cloudflare-token-file (requires a value|once)\./u);
  }
});

for (const [name, mode, error] of [["unbuilt release", "launcher-only", /Release build is not verified/u], ["legacy bootstrap record", undefined, /bootstrap install/u],
  ["malformed record mode", "x", /Malformed build record mode/u], ["bootstrap record", "bootstrap", /bootstrap install/u]] as const) void test(`launcher-only refuses ${name}`, async () => {
  const { runtime } = fixture(); const gitExecutable = (await runtime.run(process.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).output.trim().split(/\r?\n/u)[0]!;
  if (name === "unbuilt release") rmSync(join(runtime.checkout, "packages/cli/dist/bin.js"));
  writeFileSync(join(runtime.tools, "checkout.json"), JSON.stringify({ owner: "cairn-bootstrap", mode, checkout: runtime.checkout, head: "", lock: "", modules: "", binary: "", artifacts: "" }));
  await assert.rejects(prepareCheckout({ ...runtime, platform: "win32" }, parseBootstrapArguments(["--launcher-only", runtime.checkout, "--node", runtime.node, "--git", gitExecutable])), error);
});

for (const [help, status, target] of [["usage: cairn setup", "fulfilled", "next release"], ["", "rejected", "existing source"]] as const) void test(`launcher-only keeps the ${target} record after replacement help ${status}`,
  { skip: process.platform === "win32", timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
    const { runtime } = artifactFixture(context, () => {}); const gitExecutable = (await runtime.run("/usr/bin/which", ["git"])).output.trim();
    const options = parseBootstrapArguments(["--launcher-only", runtime.checkout, "--node", runtime.node, "--git", gitExecutable]);
    await prepareCheckout(runtime, options);
    const next = join(runtime.home, "next release"); cpSync(runtime.checkout, next, { recursive: true });
    writeFileSync(join(next, "packages", "cli", "dist", "bin.js"), `console.log(${JSON.stringify(help)});`);
    const [result] = await Promise.allSettled([prepareCheckout(runtime, { ...options, launcherOnly: { ...options.launcherOnly!, checkout: next } })]);
    assert.equal(result?.status, status);
    assert.equal((JSON.parse(readFileSync(join(runtime.tools, "checkout.json"), "utf8")) as { checkout: string }).checkout, join(runtime.home, target));
    assert.ok(readFileSync(join(runtime.home, ".local", "bin", "cairn.mjs"), "utf8").includes(`const checkout=${JSON.stringify(join(runtime.home, target))};`));
  });

void test("launcher conflicts and malformed records stop without overwriting the person's file", { skip: process.platform !== "darwin" }, async (context) => {
  const { runtime, commandPaths } = artifactFixture(context, () => {});
  const bin = join(runtime.home, ".local", "bin"); mkdirSync(bin, { recursive: true });
  const launcher = join(bin, "cairn"); writeFileSync(launcher, "keep launcher");
  await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), /Conflicting launcher/u);
  assert.equal(readFileSync(launcher, "utf8"), "keep launcher");
  assert.equal(existsSync(join(runtime.tools, "checkout.json")), false);
  rmSync(launcher);
  const script = join(bin, "cairn.mjs"); writeFileSync(script, "keep script");
  await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), /Conflicting launcher/u);
  assert.equal(readFileSync(script, "utf8"), "keep script");
  rmSync(script);
  const connector = join(bin, "cairn-connector"); writeFileSync(connector, "keep connector");
  await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), /Conflicting launcher: .*cairn-connector$/u);
  assert.equal(readFileSync(connector, "utf8"), "keep connector");
  rmSync(connector);
  commandPaths.set("cairn-connector.cmd", join(runtime.home, "foreign", "cairn-connector.cmd"));
  await assert.rejects(prepareCheckout({ ...runtime, platform: "win32", git: (await runtime.run("/usr/bin/which", ["git"])).output.trim() }, { setupArguments: [] }), /resolves another cairn command/u);
  writeFileSync(join(runtime.tools, "checkout.json"), "{}");
  await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), /Conflicting build record/u);
});

void test("installed launcher preserves the user's PATH for children while running pinned Node", { skip: process.platform === "win32" }, async (context) => {
  const binary = `if(process.argv[2]!=='setup'){(async()=>{const {nativeRun}=await import(${JSON.stringify(new URL("./bootstrap-tools.mts", import.meta.url).href)});
const child=await nativeRun(new AbortController().signal)('/bin/sh',['-c','printf "%s\\\\n" "$PATH"; pnpm --version']);
console.log(JSON.stringify({node:process.execPath,...child}));})().catch(error=>{console.error(error);process.exitCode=1;});}`;
  const { runtime } = artifactFixture(context, () => {}, binary);
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  const foreign = join(runtime.home, "user-bin"); mkdirSync(foreign);
  writeFileSync(join(foreign, "pnpm"), "#!/bin/sh\necho 12.16.1\n", { mode: 0o755 });
  const userPath = `${foreign}:${process.env.PATH}`;
  const launched = await runtime.run(join(runtime.home, ".local", "bin", "cairn"), [], false, undefined, undefined, { PATH: userPath });
  assert.equal(launched.code, 0, launched.output);
  assert.deepEqual(JSON.parse(launched.output), { node: process.execPath, code: 0, output: `${userPath}\n12.16.1\n` });
});

async function runInstalledLauncher(run: ReturnType<typeof fixture>["runtime"]["run"], platform: string, bin: string, name: string) {
  const launcher = join(bin, platform === "win32" ? `${name}.cmd` : name);
  const source = readFileSync(launcher, "utf8");
  assert.match(source, / --disable-warning=ExperimentalWarning /u);
  const invocation = source.match(/"([^"]+)" (--[^ ]+) "([^"]+)" %\*/u);
  if (platform === "win32") assert.equal(invocation?.[3], join(bin, `${name}.mjs`));
  const native = platform === "win32" && process.platform === "win32", args = native ? ["restart"] : ["restart", "two words"];
  const launched = platform !== "win32" ? await run(launcher, args)
    : native ? await run("cmd.exe", ["/d", "/s", "/c", `.\\${name}.cmd restart`], false, undefined, bin)
    : await run(invocation![1]!, [...invocation!.slice(2), ...args]);
  return { launched, args };
}

void test("bootstrap setup and installed launchers suppress only experimental warnings", async (context) => {
  const { runtime, calls } = artifactFixture(context, () => {}, `require('node:sqlite');process.emitWarning('kept warning','DeprecationWarning');console.log(JSON.stringify(process.execArgv));`);
  const gitExecutable = (await runtime.run(process.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).output.trim().split(/\r?\n/u)[0]!;
  for (const platform of process.platform === "win32" ? ["win32"] : ["darwin", "win32"]) {
    calls.length = 0;
    assert.equal(await prepareCheckout({ ...runtime, platform, git: gitExecutable }, { setupArguments: [] }), 0);
    const setup = calls.find(call => call.includes("setup"))!;
    assert.equal(setup[1], "--disable-warning=ExperimentalWarning");
    const bin = platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local", "bin");
    for (const name of ["cairn", "cairn-connector"]) {
      const { launched, args } = await runInstalledLauncher(runtime.run, platform, bin, name);
      assert.equal(launched.code, 0, launched.output);
      assert.match(launched.output, /\["--disable-warning=ExperimentalWarning"\]/u);
      assert.doesNotMatch(launched.output, /ExperimentalWarning:|trace-warnings/u);
      assert.match(launched.output, /DeprecationWarning: kept warning/u);
      if (name === "cairn-connector") assert.ok(launched.output.includes(JSON.stringify({ entry: join(realpathSync(runtime.tools), "releases", `cairn-${git(runtime.checkout, "rev-parse", "HEAD")}`, "packages/connector/dist/bin.js"), args })), launched.output);
    }
  }
});

void test("Windows launcher forwards setup while PATH commands stay inside the harness", async () => {
  const { runtime } = fixture();
  const gitExecutable = (await runtime.run(process.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).output.trim().split(/\r?\n/u)[0]!;
  const options = { setupArguments: ["--join", "member payload", "--answers", join(runtime.home, "answers.json")] };
  const launcher = join(dirname(runtime.tools), "bin", "cairn.cmd");
  const pathCommands: string[] = [];
  const stages: string[] = [];
  const run: typeof runtime.run = (command, argumentsList, interactive, timeout, cwd) => {
    if (/powershell/iu.test(command)) {
      assert.equal(command, SYSTEM_POWERSHELL, "the bootstrap starts the System32 Windows PowerShell");
      assert.equal(timeout, pathCommands.length === 0 ? 120_000 : 30_000);
      pathCommands.push(argumentsList.at(-1) as string);
      return Promise.resolve({ code: 0, output: argumentsList.at(-1)?.includes("Get-Command") === true ? `${launcher}\r\n${join(dirname(launcher), "cairn-connector.cmd")}` : "" });
    }
    return runtime.run(command, argumentsList, interactive, timeout, cwd);
  };
  assert.equal(await prepareCheckout({ ...runtime, platform: "win32", git: gitExecutable, run, say: (line: string) => stages.push(line), log: (line: string) => stages.push(line) }, options), 0);
  assert.match(readFileSync(launcher, "utf8"), /%\*\r\nexit \/b %errorlevel%/u);
  assert.equal(pathCommands.length, 3);
  assert.match(pathCommands[2] as string, /Get-Command cairn\.cmd/u);
  for (const stage of ["PATH registry update", "PATH environment broadcast", "PATH command proof"]) assert.ok(stages.some(line => line.startsWith("[timing]") && line.includes("exit=0") && line.endsWith(`bootstrap ${stage}`)), stage);
});

void test("Windows launcher publishers refuse a concurrent writer and recover an interrupted publish", async () => {
  const { runtime, commandPaths } = fixture();
  const tools = join(runtime.home, "Cairn", "tools"), bin = join(dirname(tools), "bin");
  mkdirSync(tools, { recursive: true });
  for (const name of ["cairn.cmd", "cairn-connector.cmd"]) commandPaths.set(name, join(bin, name));
  const gitExecutable = (await runtime.run(process.platform === "win32" ? "where.exe" : "/usr/bin/which", ["git"])).output.trim().split(/\r?\n/u)[0]!;
  const publish = () => prepareCheckout({ ...runtime, tools, platform: "win32", git: gitExecutable }, { setupArguments: [] });
  assert.equal(await publish(), 0);
  const manifest = join(tools, "launcher.json"), script = join(bin, "cairn.mjs");
  const tracked = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, string[]>;
  tracked[script] = ["f".repeat(64), createHash("sha256").update(readFileSync(script)).digest("hex")];
  const prior = JSON.stringify(tracked); writeFileSync(manifest, prior);
  const database = new DatabaseSync(join(tools, "launcher.lock.db"));
  database.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(publish(), /launcher.*lock/i);
    await assert.rejects(refreshWindowsHostLauncher(runtime.environment, runtime.checkout), /launcher.*lock/i);
    assert.equal(readFileSync(manifest, "utf8"), prior);
  } finally { database.close(); }
  await refreshWindowsHostLauncher(runtime.environment, runtime.checkout);
  const updated = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, string[]>;
  const hashes = updated[script]!;
  assert.equal(hashes.length, 2);
  assert.ok(hashes.includes(createHash("sha256").update(readFileSync(script)).digest("hex")));
});

void test("an empty CLI success invalidates the owned record so a rerun repairs it", async (context) => {
  const { runtime } = artifactFixture(context, () => {});
  await assert.rejects(prepareCheckout({ ...runtime, run: (command, argumentsList, interactive, timeout, cwd) => argumentsList.includes("--help")
    ? Promise.resolve({ code: 0, output: "" }) : runtime.run(command, argumentsList, interactive, timeout, cwd) }, { setupArguments: [] }), /Cannot run the built/u);
  assert.throws(() => readFileSync(join(runtime.tools, "checkout.json")), { code: "ENOENT" });
});


void test("login PATH follows bash startup order and ZDOTDIR, and rejects unsupported shells", { skip: process.platform !== "darwin", timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  for (const scenario of [".bash_profile", ".bash_login", ".profile", "missing", "ZDOTDIR", "zshenv", "foreign-connector", "unsupported", "relative-shell", "relative-zdotdir"]) await context.test(scenario, async (child) => {
    const { runtime, calls } = fixture();
    const previous = { HOME: process.env.HOME, ZDOTDIR: process.env.ZDOTDIR, SHELL: process.env.SHELL };
    process.env.HOME = runtime.home;
    process.env.SHELL = scenario === "unsupported" ? "/bin/fish" : scenario === "relative-shell" ? "bash" : scenario.includes("dotdir") || ["ZDOTDIR", "zshenv", "foreign-connector"].includes(scenario) ? "/bin/zsh" : "/bin/bash";
    process.env.ZDOTDIR = scenario === "relative-zdotdir" ? "relative" : join(runtime.home, "zsh");
    mkdirSync(join(runtime.home, "zsh"));
    if (scenario === "zshenv") {
      delete process.env.ZDOTDIR;
      writeFileSync(join(runtime.home, ".zshenv"), 'ZDOTDIR="$HOME/zsh"\n');
    }
    child.after(() => {
      for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    });
    if (scenario === "foreign-connector") {
      mkdirSync(join(runtime.home, "foreign")); writeFileSync(join(runtime.home, "foreign", "cairn-connector"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(runtime.home, "zsh", ".zshrc"), 'PATH="$HOME/foreign:$PATH"\n');
      await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), /login shell cannot resolve the Cairn tools/u);
      return;
    }
    const names = [".bash_profile", ".bash_login", ".profile"];
    const selected = scenario === "missing" ? ".bash_profile" : scenario;
    if (names.includes(scenario)) for (const name of names.slice(names.indexOf(scenario))) writeFileSync(join(runtime.home, name), "# existing\n");
    if (["unsupported", "relative-shell", "relative-zdotdir"].includes(scenario)) {
      await assert.rejects(prepareCheckout(runtime, { setupArguments: [] }), scenario === "relative-zdotdir" ? /ZDOTDIR must be absolute/u : /Use zsh or bash/u);
      assert.equal(calls.some((call) => call[0] === process.env.SHELL && call.includes("-l")), false);
      return;
    }
    assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
    const profile = ["ZDOTDIR", "zshenv"].includes(scenario) ? join(runtime.home, "zsh", ".zprofile") : join(runtime.home, selected);
    assert.match(readFileSync(profile, "utf8"), /export PATH=/u);
    assert.ok(calls.some((call) => call[0] === process.env.SHELL && call.includes("-l")));
    assert.throws(() => readFileSync(join(runtime.home, ".zprofile")), { code: "ENOENT" });
    if (names.includes(scenario)) for (const name of names.slice(names.indexOf(scenario) + 1)) assert.equal(readFileSync(join(runtime.home, name), "utf8"), "# existing\n");
  });
});

function windowsPathLimitValue(scenario: string, bin: string): string {
  return scenario === "raw-limit" ? "x".repeat(32767 - bin.length - 1) : scenario === "expanded-limit" ? "%CAIRN_TEST_PATH%" : "";
}

function windowsPathValue(scenario: string, bin: string): string {
  return scenario === "reference" ? "%USERPROFILE%\\Tools" : scenario === "duplicate" ? bin.toUpperCase()
    : scenario === "duplicate-reference" ? "%CAIRN_TEST_BIN%" : scenario === "duplicate-trailing" ? `${bin.toUpperCase()}\\`
    : windowsPathLimitValue(scenario, bin);
}

void test("Windows PATH writes retain raw references and kind, handle empty values, and refuse length limits", { skip: process.platform !== "win32", timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  for (const scenario of ["reference", "empty", "duplicate", "duplicate-reference", "duplicate-trailing", "raw-limit", "expanded-limit", "broadcast-failure"]) await context.test(scenario, async () => {
    const { runtime } = fixture();
    const bin = join(dirname(runtime.tools), "bin");
    const key = `Software\\CairnBootstrapTest-${runtime.home.split(/[\\/]/u).at(-1)}`;
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const data = join(runtime.home, "registry.json");
    const raw = windowsPathValue(scenario, bin);
    writeFileSync(data, JSON.stringify({ raw, machine: "C:\\Windows", expansion: "x".repeat(32767 - bin.length) }));
    const prefix = `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $fixture=Get-Content -Raw -LiteralPath ${quote(data)} | ConvertFrom-Json; `;
    const execute = async (source: string) => {
      const result = await runtime.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(prefix + source, "utf16le").toString("base64")]);
      assert.equal(result.code, 0, result.output); return result.output.trim();
    };
    await execute(`$key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey(${quote(key + "\\Environment")}); try{$key.SetValue('Path',[string]$fixture.raw,[Microsoft.Win32.RegistryValueKind]::ExpandString)}finally{$key.Dispose()}`);
    let broadcasts = 0;
    const run: typeof runtime.run = (command, argumentsList, interactive, timeout, cwd, environment) => {
      if (!/powershell/iu.test(command)) return runtime.run(command, argumentsList, interactive, timeout, cwd, environment);
      assert.equal(command, SYSTEM_POWERSHELL, "the bootstrap starts the System32 Windows PowerShell");
      const source = argumentsList.at(-1) as string;
      if (source.includes("Get-Command cairn.cmd")) return Promise.resolve({ code: 0, output: ["cairn.cmd", "cairn-connector.cmd"].map(name => join(bin, name)).join("\r\n") });
      if (source.includes("SendMessageTimeout")) { broadcasts += 1; if (scenario === "broadcast-failure") return Promise.resolve({ code: 1, output: "broadcast refused" }); }
      const isolated = source.replaceAll("[Environment]::GetEnvironmentVariable('Path','Machine')", "[string]$fixture.machine");
      const redirect = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class RegistrySandbox { [DllImport("advapi32.dll")] public static extern int RegOverridePredefKey(IntPtr key, IntPtr replacement); }'; $sandbox=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(${quote(key)},$true); if([RegistrySandbox]::RegOverridePredefKey([IntPtr](-2147483647),$sandbox.Handle.DangerousGetHandle()) -ne 0){throw 'Registry redirect failed'}; `;
      return runtime.run(command, ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(prefix + redirect + `$env:CAIRN_TEST_BIN=${quote(bin)}; $env:CAIRN_TEST_PATH=[string]$fixture.expansion; ` + isolated, "utf16le").toString("base64")]);
    };
    try {
      const pending = prepareCheckout({ ...runtime, run }, { setupArguments: [] });
      if (scenario.endsWith("limit") || scenario === "broadcast-failure") await assert.rejects(pending, /Cannot verify/u);
      else assert.equal(await pending, 0);
      const actual = JSON.parse(await execute(`$key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(${quote(key + "\\Environment")}); try{[pscustomobject]@{raw=$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);kind=[string]$key.GetValueKind('Path')}|ConvertTo-Json -Compress}finally{$key.Dispose()}`)) as { raw: string; kind: string };
      const expected = scenario.endsWith("limit") || scenario.startsWith("duplicate") ? raw : raw === "" ? bin : `${bin};${raw}`;
      assert.deepEqual(actual, { raw: expected, kind: "ExpandString" }, scenario);
      assert.equal(broadcasts, scenario.endsWith("limit") ? 0 : 1, scenario);
    } finally { await execute(`[Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree(${quote(key)})`); }
  });
});

void test("CAI-3269: the launcher step records the bin folder, the launcher files and the profile line once", { skip: process.platform !== "darwin", timeout: SCRIPT_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const { runtime } = fixture();
  const previous = { HOME: process.env.HOME, SHELL: process.env.SHELL };
  Object.assign(process.env, { HOME: runtime.home, SHELL: "/bin/bash" });
  context.after(() => { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const path = receiptPath({ HOME: runtime.home }, "darwin") as string;
  const rows = () => readFileSync(path, "utf8").trim().split("\n").map((row) => JSON.parse(row) as Record<string, string>);
  const bin = join(runtime.home, ".local", "bin");
  const profile = join(runtime.home, ".bash_profile");
  // The tools step has already made and recorded the bootstrap root by the time the launcher step runs.
  mkdirSync(dirname(path), { recursive: true });
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  const first = rows();
  const binary = join(runtime.tools, "releases", `cairn-${git(runtime.checkout, "rev-parse", "HEAD")}`, "packages/cli/dist/bin.js");
  const identity = statSync(binary, { bigint: true });
  assert.deepEqual(first.filter((row) => row.kind === "folder" && !row.path?.includes(".cairn-archive-")).map((row) => [row.path, row.ownership]), [[join(runtime.tools, "releases"), "created"], [join(runtime.tools, "releases", `cairn-${git(runtime.checkout, "rev-parse", "HEAD")}`), "created"], [bin, "shared"]]);
  assert.deepEqual(first.filter((row) => row.kind === "file").map((row) => [row.path, row.ownership]).sort(),
    [...["cairn", "cairn-connector", "cairn-connector.mjs", "cairn.mjs"].map(name => join(bin, name)), join(runtime.tools, "checkout.json"), join(runtime.tools, "launcher.json")].sort().map(path => [path, "created"]));
  const lines = first.filter((row) => row.kind === "line");
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]?.path, lines[0]?.ownership], [profile, "shared"]);
  assert.equal(lines[0]?.text, readFileSync(profile, "utf8").trim());
  assert.deepEqual(first.map((row) => row.kind).filter((kind) => kind === "begin" || kind === "end"), ["begin", "end"]);
  assert.equal(await prepareCheckout(runtime, { setupArguments: [] }), 0);
  const stages = rows().filter(row => row.kind === "folder" && row.path?.includes(".cairn-archive-"));
  assert.equal(statSync(binary, { bigint: true }).ino, identity.ino);
  assert.equal(stages.length, 1);
  for (const stage of stages) { assert.match(basename(stage.path!), /^\.cairn-archive-[a-f0-9]{8}$/u); assert.equal(stage.ownership, "created"); assert.equal(existsSync(stage.path!), false); }
  assert.deepEqual(rows().filter(row => row.path !== undefined && !stages.some(stage => stage.path === row.path)), first.filter(row => row.path !== undefined && !row.path.includes(".cairn-archive-")));
});

void test("bootstrap publishes the launchers when setup exits 5 for agents left out, and on no other failure", async context => {
  for (const code of [5, 4]) {
    // The fixture binary stands in for the staged CLI's setup run.
    const { runtime } = artifactFixture(context, () => {}, `process.exitCode = ${String(code)};`,
      { finalize: "require('node:fs').writeFileSync(require('node:path').join(process.env.HOME, 'finalized'), '');" });
    const run: typeof runtime.run = (command, args, interactive, timeout, cwd, environment) =>
      runtime.run(command, args, interactive, timeout, cwd, { ...runtime.environment, ...environment });
    assert.equal(await prepareCheckout({ ...runtime, run, print: () => undefined }, { ref: "8".repeat(40), setupArguments: [] }), code);
    const bin = runtime.platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local", "bin");
    assert.equal(existsSync(join(bin, "cairn.mjs")), code === 5);
    // Only a Windows bootstrap has a launcher release to finalize.
    assert.equal(existsSync(join(runtime.home, "finalized")), code === 5 && runtime.platform === "win32");
  }
});

void test("an upgrade from A to B to C keeps C and B and deletes A, and a failed upgrade deletes nothing", async context => {
  const { runtime } = artifactFixture(context, () => {});
  let setupCode = 0;
  const run: typeof runtime.run = (command, args, interactive, timeout, cwd, environment) => {
    if (command === "/bin/ps") return Promise.resolve({ code: 0, output: "  7 Thu Jan  1 00:00:00 2026 node unrelated.mjs\n" });
    if (args.at(-1)?.includes("Win32_Process") === true) return Promise.resolve({ code: 0, output: JSON.stringify([{ node: true, command: "node unrelated.mjs", started: null }]) });
    if (interactive === true && setupCode !== 0) return Promise.resolve({ code: setupCode, output: "" });
    return runtime.run(command, args, interactive, timeout, cwd, environment);
  };
  const upgrade = (digit: string) => prepareCheckout({ ...runtime, run }, { ref: digit.repeat(40), setupArguments: [] });
  const present = () => ["a", "b", "c", "d"].filter(digit => existsSync(join(runtime.tools, "releases", `cairn-${digit.repeat(40)}`)));
  assert.equal(await upgrade("a"), 0);
  assert.equal(await upgrade("b"), 0);
  setupCode = 1;
  assert.equal(await upgrade("c"), 1);
  assert.deepEqual(present(), ["a", "b", "c"]);
  setupCode = 0;
  assert.equal(await upgrade("c"), 0);
  assert.deepEqual(present(), ["b", "c"]);
});

void test("a launcher left on A by a failed launcher write keeps A at the next upgrade", async context => {
  const { runtime } = artifactFixture(context, () => {});
  const run: typeof runtime.run = (command, args, interactive, timeout, cwd, environment) => {
    if (command === "/bin/ps") return Promise.resolve({ code: 0, output: "  7 Thu Jan  1 00:00:00 2026 node unrelated.mjs\n" });
    if (args.at(-1)?.includes("Win32_Process") === true) return Promise.resolve({ code: 0, output: JSON.stringify([{ node: true, command: "node unrelated.mjs", started: null }]) });
    return runtime.run(command, args, interactive, timeout, cwd, environment);
  };
  const upgrade = (digit: string) => prepareCheckout({ ...runtime, run }, { ref: digit.repeat(40), setupArguments: [] });
  assert.equal(await upgrade("a"), 0);
  const launcher = join(runtime.platform === "win32" ? join(dirname(runtime.tools), "bin") : join(runtime.home, ".local", "bin"), "cairn.mjs");
  const stillOnA = readFileSync(launcher, "utf8");
  assert.equal(await upgrade("b"), 0);
  // The state a failed launcher write leaves: the build record names B, the launcher still names A.
  writeFileSync(launcher, stillOnA);
  assert.equal(await upgrade("c"), 0);
  assert.equal(existsSync(join(runtime.tools, "releases", `cairn-${"a".repeat(40)}`)), true);
});

void test("the upgrade delete reads the real process list of this system", async () => {
  const root = temporary(), tools = join(root, "tools"), releases = join(tools, "releases");
  const release = (digit: string) => join(releases, `cairn-${digit.repeat(40)}`);
  for (const digit of ["a", "b", "c"]) mkdirSync(release(digit), { recursive: true });
  const query = releaseProcessQuery(process.platform, () => SYSTEM_POWERSHELL);
  const listProcesses = async () => (await nativeRun(new AbortController().signal)(query.program, query.argumentList, false, SCRIPT_TEST_HANG_CEILING_MILLISECONDS, undefined, query.environment)).output;
  // Every process here is younger than 1970, so none that hides its release blocks.
  assert.deepEqual(await pruneAfterUpgrade({ platform: process.platform, environment: { HOME: root }, home: root, tools, bin: join(root, "bin"),
    checkout: release("c"), previous: release("b"), launcher: { writtenAt: 0, names: [] }, listProcesses }), []);
  assert.deepEqual(["a", "b", "c"].map(digit => existsSync(release(digit))), [false, true, true]);
});
