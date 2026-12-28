import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, open, readFile, rename, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { prepareWindowsLaneEnvironment } from "../src/windows-lane-environment.ts";
import { configureGitHubWorktree, installGitHubLaneCommands } from "../src/github-lane-environment.ts";
import { installWindowsGitHubLauncher, writeWindowsLauncherManifest } from "../src/windows-gh-launcher.ts";
import { systemGitRunner } from "../src/corpus/publication-collector.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { removeScratch } from "../../../test-support/remove-scratch.mts";
// The product reports a path's long spelling; a Windows runner's temp folder is an 8.3 short spelling.
const scratchBase = process.platform === "win32" ? realpathSync.native(tmpdir()) : tmpdir();

const execute = promisify(execFile);
const nativeWindows = {
  skip: process.platform !== "win32" && "requires native Windows execFile and filesystem behavior",
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
};
const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === "PATH") ?? "Path";
const moduleUrl = new URL("../src/windows-lane-environment.ts", import.meta.url).href;
const driver = `import { prepareWindowsLaneEnvironment } from ${JSON.stringify(moduleUrl)};
console.log(JSON.stringify(await prepareWindowsLaneEnvironment(process.argv[1], new AbortController().signal)));`;

async function run<TResult = { kind: string }>(repository: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  source = driver, nodeOptions: readonly string[] = []): Promise<TResult> {
  const output = await execute(process.execPath, [...nodeOptions, "--input-type=module", "--eval", source, repository], {
    cwd, env, signal, windowsHide: true,
  });
  return JSON.parse(output.stdout) as TResult;
}

void test("native Windows runtime reads the pin and executes the installed node.exe", nativeWindows, async (context) => {
  const root = await mkdtemp(join(scratchBase, "cairn-node-runtime-"));
  try {
    const repository = join(root, "repository", "nested");
    const local = join(root, "local");
    const tools = join(local, "Cairn", "tools");
    const installed = join(tools, `node-v${process.versions.node}`);
    await mkdir(repository, { recursive: true });
    await mkdir(installed, { recursive: true });
    await copyFile(process.execPath, join(installed, "node.exe"));
    await writeFile(join(installed, "pnpm.cmd"), '@ "%~dp0node.exe" %*\r\n');
    const pinPath = join(root, "repository", ".nvmrc");
    await writeFile(pinPath, `${process.versions.node}\n`);
    const localKey = Object.keys(process.env).find((key) => key.toUpperCase() === "LOCALAPPDATA") ?? "LOCALAPPDATA";
    const profileKey = Object.keys(process.env).find((key) => key.toUpperCase() === "USERPROFILE") ?? "USERPROFILE";
    const environment = { ...process.env, [localKey]: local, [profileKey]: join(root, "profile") };
    const runPinned = async (pin: string) => {
      const result = await run(repository, repository, environment, context.signal);
      context.diagnostic(`node=${process.version} pin=${pin} kind=${result.kind}`);
      return result;
    };
    assert.deepEqual(await runPinned(process.versions.node), { kind: "ready", environment: { PATH: `${installed};${process.env[pathKey]}` } });
    await rename(installed, join(tools, "node-v0.0.0"));
    await writeFile(pinPath, "0.0.0\n");
    assert.deepEqual(await runPinned("0.0.0"), { kind: "refused", requiredNodeVersion: "0.0.0" });
  } finally {
    await removeScratch(root);
  }
});

void test("the unpinned warning reports the version found on lane PATH", nativeWindows, async context => {
  const root = await mkdtemp(join(scratchBase, "cairn-node-path-"));
  context.after(() => removeScratch(root));
  const repository = join(root, "repository");
  const bin = join(root, "bin");
  await mkdir(repository);
  await mkdir(bin);
  await copyFile(process.execPath, join(bin, "node.exe"));
  await copyFile(join(process.env.SystemRoot!, "System32", "where.exe"), join(root, "node.exe"));
  const result = await run(repository, root, { ...process.env, [pathKey]: bin }, context.signal);
  assert.deepEqual(result, {
    kind: "ready", warning: `No .nvmrc in ${repository}. Using Node ${process.version} from PATH.`,
  });
});

void test("native fixture Git leaves the pinned Node first even when Git ships a node.exe", nativeWindows, async context => {
  const root = await mkdtemp(join(scratchBase, "cairn-fixture-git-"));
  context.after(() => removeScratch(root));
  const pinnedNode = join(root, "pinned");
  const nativeGit = join(root, "native-git");
  const where = join(process.env.SystemRoot!, "System32", "where.exe");
  await Promise.all([mkdir(pinnedNode), mkdir(nativeGit)]);
  await copyFile(process.execPath, join(pinnedNode, "node.exe"));
  await copyFile(where, join(nativeGit, "node.exe"));
  const gitProgram = "git.exe";
  const git = join(nativeGit, gitProgram);
  const gitScript = join(root, "git-fixture.cjs");
  await copyFile(await installWindowsGitHubLauncher(nativeGit), git);
  await writeFile(gitScript, `
    if (process.argv.includes("--version")) console.log("git version fixture");
    else { console.error("fatal: not a git repository"); process.exitCode = 128; }
  `);
  await writeWindowsLauncherManifest(git, [process.execPath, gitScript]);
  const environment = { ...process.env, [pathKey]: `${pinnedNode};${nativeGit};${process.env[pathKey]}` };
  const relayDirectory = await installGitHubLaneCommands(join(root, "connector"), join(root, "credential"), environment, true);
  assert.ok(relayDirectory);
  const routing = await configureGitHubWorktree(root, relayDirectory, context.signal, environment);
  const guard = new URL("../../../scripts/test-process-guard.mts", import.meta.url).href;
  const laneEnvironment = { ...environment, ...routing, [pathKey]: `${relayDirectory};${environment[pathKey]}` };
  const path = await run<string>(root, root, laneEnvironment, context.signal, "console.log(JSON.stringify(process.env.PATH))", ["--import", guard]);
  const fixtureEnvironment = { ...environment, [pathKey]: path };
  const locate = systemGitRunner(fixtureEnvironment, where);
  const [node, shim, version] = await Promise.all([
    locate(root, ["node.exe"], context.signal), locate(root, [gitProgram], context.signal),
    systemGitRunner(fixtureEnvironment)(root, ["--version"], context.signal),
  ]);
  assert.ok(node.ok && shim.ok && version.ok);
  assert.deepEqual({
    node: node.stdout.toString().split(/\r?\n/u)[0],
    git: shim.stdout.toString().split(/\r?\n/u)[0],
    version: version.stdout.toString().trim(),
  }, {
    node: join(pinnedNode, "node.exe"),
    git: join(relayDirectory, "test-git", gitProgram),
    version: "git version fixture",
  });
});

void test("concurrent Corepack setups keep the first admitted pnpm shim usable", nativeWindows, async context => {
  const root = await mkdtemp(join(scratchBase, "cairn-node-shim-"));
  const server = createServer();
  const local = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  context.after(async () => {
    if (local === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = local;
    server.close();
    await removeScratch(root);
  });
  const installed = join(root, "Cairn", "tools", `node-v${process.versions.node}`);
  const dist = join(installed, "node_modules", "corepack", "dist");
  await mkdir(dist, { recursive: true });
  await copyFile(process.execPath, join(installed, "node.exe"));
  await writeFile(join(root, ".nvmrc"), process.versions.node);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  await writeFile(join(dist, "corepack.js"), `
    const { once } = require("node:events");
    const { rm, writeFile } = require("node:fs/promises");
    const { connect } = require("node:net");
    const { join } = require("node:path");
    void (async () => {
      const shim = join(process.argv[process.argv.indexOf("--install-directory") + 1], "pnpm.cmd");
      const socket = connect(${address.port}, "127.0.0.1");
      await once(socket, "data");
      await rm(shim, { force: true });
      const released = once(socket, "data");
      socket.write("removed");
      await released;
      await writeFile(shim, "@echo pnpm-fixture\\r\\n");
      socket.end();
    })();
  `);
  const start = async () => {
    const connected = once(server, "connection") as Promise<[Socket]>;
    const result = prepareWindowsLaneEnvironment(root, context.signal);
    const [socket] = await connected;
    return { socket, result };
  };
  const remove = (socket: Socket) => {
    const removed = once(socket, "data");
    socket.write("remove");
    return removed;
  };

  const first = await start();
  const second = await start();
  await remove(first.socket);
  first.socket.end("write");
  const admitted = await first.result;
  try {
    assert(admitted.kind === "ready" && admitted.environment?.PATH);
    const directories = admitted.environment.PATH.split(";").slice(0, -process.env[pathKey]!.split(";").length);
    await remove(second.socket);
    const shims = await Promise.all(directories.map(directory => readFile(join(directory, "pnpm.cmd"), "utf8")
      .catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
      })));
    assert(shims.includes("@echo pnpm-fixture\r\n"), "first lane lost its pnpm shim while the second setup ran");
  } finally {
    second.socket.end("write");
    await second.result;
  }
  assert.deepEqual(await second.result, admitted);
});

void test("a cleanup that hits EBUSY passes only when every holder was running before this test", async context => {
  const busy = Object.assign(new Error("resource busy"), { code: "EBUSY", path: "held.exe" });
  const written = context.mock.method(process.stderr, "write", () => true);
  const holder = (name: string, offset: number) => ({ name, pid: 7, started: new Date(performance.timeOrigin + offset).toISOString() });
  const older = holder("older", -60_000), newer = holder("newer", 60_000);
  const own = { ...holder("own", -60_000), pid: process.pid };
  const clean = (ask: () => Promise<typeof older[]>) => removeScratch("root", () => Promise.reject(busy), ask);
  await clean(() => Promise.resolve([older]));
  await assert.rejects(clean(() => Promise.resolve([older, newer])), error => error === busy);
  await assert.rejects(clean(() => Promise.resolve([own])), error => error === busy);
  await assert.rejects(clean(() => Promise.resolve([])), error => error === busy);
  await assert.rejects(clean(() => Promise.reject(new Error("refused"))), error => error === busy);
  const lines = written.mock.calls.map(call => call.arguments[0]);
  written.mock.restore();
  const named = ({ name, pid, started }: typeof older) => `${name} (PID ${pid}, started ${started})`;
  assert.deepEqual(lines, [
    `EBUSY on held.exe: held by ${named(older)}\n`,
    "The folder stays: root\n",
    `EBUSY on held.exe: held by ${named(older)}, ${named(newer)}\n`,
    `EBUSY on held.exe: held by ${named(own)}\n`,
    "EBUSY on held.exe: no holder found\n",
    "EBUSY on held.exe: holder question failed: Error: refused\n",
  ]);
});

void test("Windows names this process as the holder of a file it has open, with a readable start", nativeWindows, async context => {
  const root = await mkdtemp(join(scratchBase, "cairn-holder-"));
  const path = join(root, "held.txt");
  const file = await open(path, "w");
  context.after(async () => {
    await file.close();
    await removeScratch(root);
  });
  const busy = Object.assign(new Error("resource busy"), { code: "EBUSY", path });
  const written = context.mock.method(process.stderr, "write", () => true);
  await assert.rejects(removeScratch(root, () => Promise.reject(busy)), error => error === busy);
  const line = written.mock.calls.map(call => String(call.arguments[0])).join("");
  written.mock.restore();
  context.diagnostic(line.trim());
  const started = new RegExp(`\\(PID ${process.pid}, started ([^)]+)\\)`, "u").exec(line)?.[1];
  assert.ok(started && Date.parse(started) < performance.timeOrigin, line);
});
