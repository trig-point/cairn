#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { createWindowsTaskServiceManager, enabledTaskDefinitions } from "@cairn/host-service";
import { captureReadinessProgram, createSetupReadinessRuntime, createWslHolderRuntime, wslHolderSpec } from "../src/setup-readiness-runtime.ts";
import type { SetupToolContext } from "../src/setup-tool-spec.ts";


const context: SetupToolContext = { platform: process.platform, architecture: process.arch, environment: process.env, signal: new AbortController().signal };
const root = await mkdtemp(join(tmpdir(), "cairn-readiness-smoke-"));
const runtime = createSetupReadinessRuntime(context);
const unresolved: string[] = [];
let scratchSafe = true;
try {
  if (process.platform === "win32") {
    assert.equal((await runtime.openSsh()).state, "done-and-ours");
    const missing = await createSetupReadinessRuntime({ ...context, environment: { ...process.env, SystemRoot: root, SYSTEMROOT: root } }).openSsh();
    assert.equal(missing.state, "absent");
    console.log(JSON.stringify({ phase: "openssh", state: "done-and-ours", missingState: missing.state }));
  }
  const docker = await runtime.docker();
  console.log(JSON.stringify({ phase: "docker", state: docker.state, backend: docker.backend }));
  if (docker.state !== "done-and-ours") unresolved.push(docker.reason);
  const wslAvailable = process.platform === "win32" && (await captureReadinessProgram(context, wslHolderSpec(context).program, ["--exec", "true"])).exitCode === 0;
  if (wslAvailable) {
    const spec = { ...wslHolderSpec(context), target: { kind: "windows-task" as const, taskName: "cairn-setup-readiness-proof-holder" } };
    const manager = createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: win32.join(root, "launchers"), runTool: (program, argumentsList) => captureReadinessProgram(context, program, argumentsList) });
    assert.equal((await manager.inspect(spec.target)).status, "absent");
    scratchSafe = false;
    try {
      const holder = createWslHolderRuntime(manager, spec);
      const rendered = await manager.render(spec);
      assert.ok(rendered.status === "rendered");
      const launcher = rendered.definitions.find((definition) => definition.path.endsWith(".ps1"))!;
      await mkdir(win32.dirname(launcher.path), { recursive: true });
      await writeFile(launcher.path, "foreign launcher");
      assert.equal((await holder.holder()).state, "conflicting");
      await assert.rejects(holder.installHolder(), /launcher differs/u);
      assert.equal(await readFile(launcher.path, "utf8"), "foreign launcher");
      await rm(launcher.path);
      console.log(JSON.stringify({ phase: "foreign-launcher", state: "conflicting", preserved: true }));
      await holder.installHolder();
      const before = await manager.inspect(spec.target);
      assert.equal((await holder.holder()).state, "done-and-ours");
      await createWslHolderRuntime({ ...manager, register: () => assert.fail("rerun must not register") }, spec).installHolder();
      assert.deepEqual(await manager.inspect(spec.target), before);
      console.log(JSON.stringify({ phase: "wsl-holder", state: "done-and-ours", rerunRegistrations: 0 }));
    } finally {
      const remaining = await manager.inspect(spec.target);
      if (remaining.status !== "absent") {
        assert.ok(remaining.status === "present", "Holder cleanup unconfirmed");
        const expected = await manager.render(spec);
        assert.ok(expected.status === "rendered", "Holder ownership unconfirmed");
        assert.deepEqual(enabledTaskDefinitions(remaining.definitions), enabledTaskDefinitions(expected.definitions), "Holder ownership differs");
        const removed = await manager.remove(spec.target, expected.definitions);
        assert.ok(removed.outcome === "removed" || (removed.outcome === "refused" && removed.reason === "not-registered"), "Holder removal failed");
        assert.equal((await manager.inspect(spec.target)).status, "absent");
      }
      scratchSafe = true;
    }
  }
} finally {
  if (scratchSafe) await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify({ phase: "cleanup", scratchRemoved: !existsSync(root) }));
}
if (unresolved.length > 0) { console.log(JSON.stringify({ phase: "human-action", instructions: unresolved })); process.exitCode = 3; }
