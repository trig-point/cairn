import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { prepareWindowsLaneEnvironment } from "../src/windows-lane-environment.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { ManualTimer } from "./support/manual-timer.mts";

const installed = "C:\\fixture\\profile\\AppData\\Local\\Cairn\\tools\\node-v22.23.4\\node.exe";
const manual = "C:\\fixture\\profile\\.local\\node-v22.23.4-win-x64\\node.exe";
const machinePath = "C:\\Program Files\\nodejs;C:\\Windows\\System32;C:\\agent-bin";
const signal = new AbortController().signal;

function fixture(versions: Record<string, string | undefined> = {}, pin = "22.23.4\n", readError?: string) {
  const probes: string[] = [];
  const reads: string[] = [];
  const shims = new Set([win32.join(machinePath.split(";")[0]!, "pnpm.cmd")]);
  return {
    probes, reads, shims,
    runtime: {
      platform: "win32" as NodeJS.Platform,
      environment: { Path: machinePath, localappdata: "C:\\fixture\\profile\\AppData\\Local", UserProfile: "C:\\fixture\\profile" },
      readPin: (path: string) => {
        reads.push(path);
        if (path === "C:\\repo\\.nvmrc") {
          return readError === undefined ? Promise.resolve(pin) : Promise.reject(Object.assign(new Error(readError), { code: readError }));
        }
        return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
      },
      ensurePnpm: (program: string) => { shims.add(program.replace(/node\.exe$/u, "pnpm.cmd")); return Promise.resolve(win32.dirname(program)); },
      readVersion: (program: string) => { probes.push(program); return Promise.resolve(versions[program]); },
    },
  };
}

void test("Windows lanes resolve pnpm next to the pinned Node before Machine PATH", async () => {
  const world = fixture({ [installed]: "v22.23.4" });
  const result = await prepareWindowsLaneEnvironment("C:\\repo\\nested", signal, world.runtime);
  assert.deepEqual(result, {
    kind: "ready", environment: { PATH: `C:\\fixture\\profile\\AppData\\Local\\Cairn\\tools\\node-v22.23.4;${machinePath}` },
  });
  assert.equal(result.kind === "ready" && result.environment?.PATH?.split(";").map(directory => win32.join(directory, "pnpm.cmd")).find(shim => world.shims.has(shim)),
    installed.replace(/node\.exe$/u, "pnpm.cmd"));
  assert.deepEqual(world.reads, ["C:\\repo\\nested\\.nvmrc", "C:\\repo\\.nvmrc"]);
  assert.deepEqual(world.probes, [installed]);
  assert.equal(world.runtime.environment.Path, machinePath);
});

void test("Windows lanes accept only an exact-version manual install when the installer candidate mismatches", async () => {
  const world = fixture({ [installed]: "v24.19.0", [manual]: "v22.23.4" });
  assert.deepEqual(await prepareWindowsLaneEnvironment("C:\\repo", signal, world.runtime), {
    kind: "ready", environment: { PATH: `C:\\fixture\\profile\\.local\\node-v22.23.4-win-x64;${machinePath}` },
  });
  assert.deepEqual(world.probes, [installed, manual]);
  const controller = new AbortController();
  const ensurePnpm = () => { controller.abort(); return Promise.resolve(undefined); };
  await assert.rejects(prepareWindowsLaneEnvironment("C:\\repo", controller.signal, { ...world.runtime, ensurePnpm }),
    { name: "AbortError" });
});

void test("missing or mismatched pinned Node refuses with its version and never searches PATH", async () => {
  for (const versions of [{}, { [installed]: "v22.23.0", [manual]: "v24.19.0" }]) {
    const world = fixture(versions);
    assert.deepEqual(await prepareWindowsLaneEnvironment("C:\\repo", signal, world.runtime), {
      kind: "refused", requiredNodeVersion: "22.23.4",
    });
    assert.deepEqual(world.probes, [installed, manual]);
  }
});

void test("empty, malformed and out-of-range pins refuse before executable probes", async () => {
  for (const pin of ["", "lts/*", "22.23.4\n24.19.0", "65536.0.0", "022.23.4"]) {
    const world = fixture({}, pin);
    assert.deepEqual(await prepareWindowsLaneEnvironment("C:\\repo", signal, world.runtime), { kind: "refused" });
    assert.deepEqual(world.probes, []);
  }
});

void test("an unreadable pin refuses without a version and without executable probes", async () => {
  for (const code of ["EACCES", "EISDIR", "EPERM"]) {
    const world = fixture({}, "22.23.4\n", code);
    assert.deepEqual(await prepareWindowsLaneEnvironment("C:\\repo\\nested", signal, world.runtime), { kind: "refused" }, code);
    assert.deepEqual(world.probes, [], code);
  }
});

void test("a folder with no pin starts with a warning that names the folder and PATH Node", async () => {
  const world = fixture({ "node.exe": "v24.19.0" });
  assert.deepEqual(await prepareWindowsLaneEnvironment("C:\\no-pin\\deeper", signal, world.runtime), {
    kind: "ready", warning: "No .nvmrc in C:\\no-pin\\deeper. Using Node v24.19.0 from PATH.",
  });
  assert.deepEqual(world.reads, ["C:\\no-pin\\deeper\\.nvmrc", "C:\\no-pin\\.nvmrc", "C:\\.nvmrc"]);
});

void test("an aborted unpinned Node probe reports cancellation without a version", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const timer = new ManualTimer();
  const controller = new AbortController();
  const world = fixture();
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const readVersion = (_program: string, probeSignal: AbortSignal) => {
    const result = new Promise<undefined>(resolve => probeSignal.addEventListener("abort", () => resolve(undefined), { once: true }));
    start();
    return result;
  };
  const pending = prepareWindowsLaneEnvironment("C:\\no-pin", controller.signal, { ...world.runtime, readVersion });
  await started;
  timer.setTimeout(() => controller.abort(), 1);
  timer.runNext();
  assert.deepEqual(await pending, { kind: "refused", reason: "Node version probe aborted in C:\\no-pin." });
});

void test("macOS and Linux workspace creation keeps its existing environment without Node probes", async () => {
  for (const platform of ["darwin", "linux"] as const) {
    const world = fixture();
    assert.deepEqual(await prepareWindowsLaneEnvironment("/repo", signal, { ...world.runtime, platform }), { kind: "ready" });
    assert.deepEqual(world.probes, []);
    assert.deepEqual(world.reads, []);
  }
});

/** A scratch folder holding a `.nvmrc` that names nothing: a dangling link, which readFile reports as ENOENT. */
async function danglingPinFolder(context: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cairn-dangling-pin-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, "folder");
  await mkdir(folder);
  await linkDirectory(join(root, "absent-target"), join(folder, ".nvmrc"));
  return folder;
}

void test("a dangling .nvmrc refuses on Windows instead of reading as no pin", {
  skip: process.platform === "win32" ? false : "the lane check runs only on Windows",
}, async (context) => {
  const folder = await danglingPinFolder(context);
  assert.deepEqual(await prepareWindowsLaneEnvironment(folder, signal), { kind: "refused" });
  const root = await mkdtemp(join(tmpdir(), "cairn-no-pin-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  assert.equal((await prepareWindowsLaneEnvironment(root, signal)).kind, "ready", "a scratch folder with no pin at all still starts");
});

void test("a pin entry the reader reports as present but unreadable refuses without a version", async () => {
  const world = fixture({}, "22.23.4\n", "EPINUNREADABLE");
  assert.deepEqual(await prepareWindowsLaneEnvironment("C:\\repo\\nested", signal, world.runtime), { kind: "refused" });
  assert.deepEqual(world.reads, ["C:\\repo\\nested\\.nvmrc", "C:\\repo\\.nvmrc"]);
  assert.deepEqual(world.probes, []);
});
