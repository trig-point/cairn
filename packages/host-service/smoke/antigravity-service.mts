#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY, createLaunchdServiceManager, createSystemdUserServiceManager,
  type ServiceInspection, type ServiceSpec, type ToolRunner } from "../src/index.ts";
import { HOST_SERVICE_SMOKE_HANG_CEILING_MS } from "./hang-ceiling.mts";

assert.ok(process.platform === "darwin" || process.platform === "linux");
const linux = process.platform === "linux";
const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-cai4768-")));
const name = `cairn-cai4768-${randomUUID()}`;
const target = linux ? { kind: "systemd-user", unitName: name } as const : { kind: "launchd", label: name } as const;
const directory = linux ? join(homedir(), ".config/systemd/user") : join(root, "agents");
const dropIn = join(directory, `${name}.service.d`);
const tools = join(root, "verified tools%&");
const collision = join(root, "earlier", "agy");
const log = join(root, "job.jsonl");
const program = join(root, "job.mjs");
const paths = { binary: join(tools, "agy"), launcher: join(tools, "agy-launcher") };
const plain: ServiceSpec = { target, program: process.execPath, arguments: [program], workingDirectory: root,
  environment: { HOME: homedir() }, agentCommands: [], run: { kind: "always" }, logPath: join(root, "job.log") };
const paired: ServiceSpec = { ...plain, antigravityPaths: paths };
let failStart = false;
let owned = false;

const runTool: ToolRunner = (tool, args) => new Promise(settle => {
  if (tool === "loginctl" && process.argv.includes("--fixture-without-linger")) {
    settle({ exitCode: 0, stdout: "Linger=yes\n", stderr: "" });
    return;
  }
  const env = { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}`, LC_ALL: "C" };
  execFile(tool, args, { env, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
    const starting = linux ? args[1] === "start" : args[0] === "bootstrap";
    if (error === null && failStart && starting) {
      failStart = false;
      settle({ exitCode: 1, stdout, stderr: "Injected failure after native start" });
    } else settle({ exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr });
  });
});
const resolveAgentCli = (command: string) => Promise.resolve({ found: true as const, command, directory: join(root, "earlier") });
const manager = linux ? createSystemdUserServiceManager({ unitDirectory: directory, runTool, resolveAgentCli })
  : createLaunchdServiceManager({ agentsDirectory: directory, runTool, resolveAgentCli });

async function observe(inspection: ServiceInspection, expected: unknown): Promise<void> {
  assert.equal(inspection.status, "present");
  const deadline = AbortSignal.timeout(HOST_SERVICE_SMOKE_HANG_CEILING_MS);
  for (;;) {
    deadline.throwIfAborted();
    const text = await readFile(log, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const row = text.split("\n").slice(0, -1).map(line => JSON.parse(line) as { pid: number }).find(entry => entry.pid === inspection.pid);
    if (row !== undefined) { assert.deepEqual(row, expected); return; }
    await new Promise(settle => setImmediate(settle));
  }
}

async function foreignDropIn() {
  await mkdir(dropIn, { recursive: true });
  await writeFile(join(dropIn, "override.conf"), `[Service]\nEnvironment=${AGY_PATH_KEY}=/foreign/agy\n`);
}

try {
  await mkdir(tools);
  await mkdir(join(root, "earlier"));
  for (const file of [...Object.values(paths), collision]) await writeFile(file, "#!/bin/sh\nexit 77\n", { mode: 0o700 });
  await writeFile(program, String.raw`import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
const keys = [process.env.${AGY_PATH_KEY}, process.env.${AGY_LAUNCHER_PATH_KEY}];
const winners = keys[0] ? ['agy', 'agy-launcher'].map(name => realpathSync(execFileSync('/bin/sh', ['-c', 'command -v "$1"', 'lookup', name], { encoding: 'utf8', windowsHide: true }).trim())) : [];
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ keys, winners, pid: process.pid, uid: process.getuid() }) + '\n');
setInterval(() => {}, 10000);`);
  const earlier = { ...paired, agentCommands: ["fixture"] };
  assert.equal((await manager.render(earlier)).status, "refused");
  await rm(collision);
  await symlink(paths.binary, collision);
  assert.equal((await manager.render(earlier)).status, "rendered");
  console.log("PASS an earlier different executable is refused and a same-target alias is accepted");
  const desired = await manager.render(paired);
  const baseline = await manager.render(plain);
  assert.equal(desired.status, "rendered");
  assert.equal(baseline.status, "rendered");
  assert.ok(desired.environment);
  const proof = { antigravity: { paths, path: desired.environment.PATH } };
  const apply = { expectedDefinitions: desired.definitions };
  assert.equal((await manager.inspect(target)).status, "absent");
  owned = true;
  if (linux) {
    await foreignDropIn();
    assert.match(JSON.stringify(await manager.register(paired)), /foreign|drop-in/u);
    await rm(dropIn, { recursive: true });
  }
  const registered = await manager.register(paired);
  assert.equal(registered.outcome, "registered", JSON.stringify(registered));
  const live = await manager.inspect(target, proof);
  assert.equal(live.status, "present");
  assert.equal(live.antigravityReady, true, JSON.stringify(live));
  await observe(live, { keys: Object.values(paths), winners: Object.values(paths), pid: live.pid, uid: process.getuid?.() });
  console.log("PASS the native service resolved both exact paths");
  const rejected = await manager.replace(paired, undefined, { ...apply, revalidate: () => Promise.reject(new Error("fixture verifier rejected apply")) });
  assert.match(JSON.stringify(rejected), /fixture verifier rejected apply/u);
  const changed = await manager.replace(paired, undefined, { ...apply, revalidate: async () => {
    await writeFile(`${paths.binary}.next`, "#!/bin/sh\nexit 76\n", { mode: 0o700 });
    await rename(`${paths.binary}.next`, paths.binary);
    return undefined;
  } });
  assert.match(JSON.stringify(changed), /Antigravity paths changed/u);
  if (linux) {
    await foreignDropIn();
    assert.match(JSON.stringify(await manager.replace(paired, undefined, apply)), /foreign|drop-in/u);
    await rm(dropIn, { recursive: true });
  }
  assert.deepEqual(await manager.inspect(target, proof), live);
  console.log("PASS revalidation and foreign overrides leave the running service intact");
  failStart = true;
  const failed = await manager.replace({ ...paired, environment: { ...plain.environment, XDG_STATE_HOME: root } }, undefined, apply);
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.previousJob, "restored", JSON.stringify(failed));
  const recovered = await manager.inspect(target, proof);
  assert.equal(recovered.status, "present");
  assert.equal(recovered.antigravityReady, true, JSON.stringify(recovered));
  assert.deepEqual(recovered.definitions, desired.definitions);
  console.log("PASS post-start failure restores the owned definition and lookup");
  const clear = await manager.replace(plain, undefined, apply);
  assert.equal(clear.outcome, "replaced", JSON.stringify(clear));
  const cleared = await manager.inspect(target);
  assert.equal(cleared.status, "present");
  assert.notEqual(cleared.pid, recovered.pid);
  await observe(cleared, { keys: [null, null], winners: [], pid: cleared.pid, uid: process.getuid?.() });
  assert.deepEqual(cleared.definitions, baseline.definitions);
  if (linux) {
    await writeFile(desired.definitions[0]!.path, desired.definitions[0]!.text);
    for (const reload of [false, true]) {
      if (reload) assert.equal((await runTool("systemctl", ["--user", "daemon-reload"])).exitCode, 0);
      const stale = await manager.inspect(target, proof);
      assert.equal(stale.status, "present");
      assert.equal(stale.pid, cleared.pid);
      assert.equal(stale.antigravityReady, false);
    }
  }
  console.log("PASS clear starts an unpaired process and disk-only changes cannot certify it");
} finally {
  await rm(dropIn, { recursive: true, force: true });
  if (owned) {
    const removed = await manager.remove(target);
    assert.ok(removed.outcome === "removed" || removed.outcome === "refused" && removed.reason === "not-registered", JSON.stringify(removed));
  }
  await rm(root, { recursive: true, force: true });
}
