import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { assertDockerPath, launchWithDockerGuard, makeDockerDouble, readWindowsDocker, removeDockerDouble } from "../support/gateway-platform.mts";

const successful = (stdout: string) => ({ code: 0, stderr: "", stdout });
const originalPath = (root: string) => join(root, "own-logins-bin");
const fixtureDouble = async (root: string, signal: AbortSignal) => {
  const plist = join(root, "cairn.connector.plist");
  await writeFile(plist, originalPath(root));
  return makeDockerDouble(root, "codex", {}, plist, signal, () => Promise.resolve(successful(`JOURNEY_DOCKER<${join(root, "docker")}>\n`)));
};

void test("gateway Docker preflight refuses an executable ahead of the double", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-docker-order-"));
  try {
    const nodeDirectory = await mkdtemp(join(root, "node-"));
    const codexDirectory = await mkdtemp(join(root, "codex-"));
    const double = await fixtureDouble(root, context.signal);
    const plist = join(root, "cairn.connector.plist"), args = ["bootstrap", "gui/501", plist];
    const conversionPath = [nodeDirectory, codexDirectory, root].join(delimiter);
    await writeFile(plist, conversionPath);
    const bootstrapped: string[] = [];
    const launch = () => launchWithDockerGuard(args, double, context.signal, async (program, argv) => {
      assert.equal(argv.at(-1), plist);
      const path = await readFile(plist, "utf8");
      if (program === "/usr/bin/plutil") return successful(path + "\n");
      assert.deepEqual([program, ...argv], ["/bin/launchctl", ...args]);
      bootstrapped.push(path);
      return successful("");
    });
    const directory = join(nodeDirectory, "docker");
    await mkdir(directory);
    await launch();
    await rmdir(directory);
    for (const candidate of [nodeDirectory, codexDirectory]) {
      const shadow = join(candidate, "docker");
      await writeFile(shadow, "unrelated executable", { mode: 0o700 });
      await assert.rejects(launch(), /does not prefer the run's Docker double/u);
      await rm(shadow);
    }
    await writeFile(plist, originalPath(root));
    await launch();
    assert.deepEqual(bootstrapped, [conversionPath, originalPath(root)]);
    assert.equal(double.environment.PATH?.split(delimiter)[0], root);
    await removeDockerDouble(double);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("gateway Docker audit and cleanup refuse a same-content replacement", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "journey-docker-owner-"));
  try {
    const double = await fixtureDouble(root, context.signal);
    const original = join(root, "original"), bytes = await readFile(double.path);
    await rename(double.path, original);
    await writeFile(double.path, bytes, { mode: 0o700 });
    await assert.rejects(assertDockerPath(join(root, "cairn.connector.plist"), double, context.signal,
      () => Promise.resolve(successful(root))), /executable was replaced/u);
    await assert.rejects(removeDockerDouble(double), /executable was replaced/u);
    assert.deepEqual(await readFile(double.path), bytes);
    assert.deepEqual(await readFile(original), bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

void test("Windows gateway inventory refuses a WSL-only balancer", async (context) => {
  await assert.rejects(readWindowsDocker(context.signal, (program) => Promise.resolve({
    code: 0, stderr: "", stdout: program === "wsl.exe" ? "teamclaude\n" : "",
  })), /A real balancer container is present/u);
});

void test("Windows gateway inventory propagates cancellation", async () => {
  const controller = new AbortController(), reason = new Error("Inventory cancelled");
  const calls: string[] = [];
  const probe = (program: string): Promise<never> => {
    calls.push(program);
    controller.abort(reason);
    return Promise.reject(reason);
  };
  await assert.rejects(readWindowsDocker(controller.signal, probe), reason);
  await assert.rejects(readWindowsDocker(controller.signal, probe), reason);
  assert.deepEqual(calls, ["docker.exe"]);
  const finalBackend = new AbortController();
  await assert.rejects(readWindowsDocker(finalBackend.signal, (program) => {
    const resolved = Promise.resolve(successful(""));
    if (program === "wsl.exe") void resolved.then(() => finalBackend.abort(reason));
    return resolved;
  }), reason);
  const partial = await readWindowsDocker(new AbortController().signal, (program) =>
    Promise.resolve({ code: program === "docker.exe" ? 0 : 1, stdout: "", stderr: "" }));
  assert.equal(partial, "balancer inventory unconfirmed");
});
