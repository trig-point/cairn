import assert from "node:assert/strict";
import test from "node:test";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { serviceLogCommand } from "@cairn/host-service";
import { inspectOwnedSidecar, ServiceProcessStarting } from "../src/admission-service.ts";
import { launchdSidecarHost, runningLaunchdManager, type SidecarProcesses } from "./support/launchd-sidecar-host.mts";

const NODE = "/opt/cairn/node/bin/node";
const ENTRY = "/opt/cairn/release/packages/sidecar/dist/bin.js";
const ENVIRONMENT = { HOME: "/fixture/operator", XDG_CONFIG_HOME: "/fixture/operator/.config" };
const TARGET = { kind: "launchd" as const, label: "cairn.sidecar" };
const DEFINITIONS = [{ path: "/fixture/operator/Library/LaunchAgents/cairn.sidecar.plist", text: "recorded plist" }];
const DIRECT = [NODE, ENTRY];
const WRAPPED = serviceLogCommand(NODE, "/fixture/operator/.local/state/cairn/logs/sidecar.log", DIRECT);
const JOB = 4100;
const SIDECAR = 4101;

const inspect = (programArguments: readonly string[], processes: Omit<SidecarProcesses, "job">) => inspectOwnedSidecar(runningLaunchdManager(TARGET, DEFINITIONS),
  { target: TARGET, definitions: DEFINITIONS }, resolveConfigFilePath(ENVIRONMENT),
  launchdSidecarHost({ label: TARGET.label, programArguments, environment: ENVIRONMENT }, () => ({ job: JOB, ...processes })));

void test("admission names the sidecar process itself for direct and log-runner launchd jobs", async () => {
  const direct = await inspect(DIRECT, { inventory: [JOB], children: [] });
  assert.deepEqual({ pid: direct.pid, processIds: direct.processIds, programArguments: direct.programArguments }, { pid: JOB, processIds: [JOB], programArguments: DIRECT });
  const wrapped = await inspect(WRAPPED, { inventory: [JOB, SIDECAR], children: [SIDECAR] });
  assert.deepEqual({ pid: wrapped.pid, processIds: wrapped.processIds, programArguments: wrapped.programArguments, processFree: wrapped.processFree },
    { pid: SIDECAR, processIds: [SIDECAR], programArguments: DIRECT, processFree: false });
});

void test("a log-runner job without exactly one qualified sidecar child is unconfirmed", async () => {
  const cases = [
    { name: "no child", inventory: [JOB], children: [] },
    { name: "two children", inventory: [JOB, SIDECAR, SIDECAR + 1], children: [SIDECAR, SIDECAR + 1] },
    { name: "child outside the entrypoint inventory", inventory: [JOB, SIDECAR], children: [SIDECAR + 7] },
  ];
  for (const { name, ...processes } of cases) {
    await assert.rejects(inspect(WRAPPED, processes), (error: unknown) => error instanceof Error && error.message === "running service process unconfirmed"
      && (error instanceof ServiceProcessStarting) === (name === "no child"), name);
  }
});

void test("a sidecar child the log runner spawns during inspection is in the inventory read after it", async () => {
  let reads = 0;
  const host = launchdSidecarHost({ label: TARGET.label, programArguments: WRAPPED, environment: ENVIRONMENT }, () => {
    reads += 1;
    // The runner spawns its child before the second process read.
    return reads < 2 ? { job: JOB, inventory: [JOB], children: [] } : { job: JOB, inventory: [JOB, SIDECAR], children: [SIDECAR] };
  });
  const owned = await inspectOwnedSidecar(runningLaunchdManager(TARGET, DEFINITIONS), { target: TARGET, definitions: DEFINITIONS }, resolveConfigFilePath(ENVIRONMENT), host);
  assert.deepEqual({ pid: owned.pid, processIds: owned.processIds }, { pid: SIDECAR, processIds: [SIDECAR] });
});
