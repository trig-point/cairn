import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssetHealth, ServiceDefinition, ServiceInspection, ServiceManager, ServiceResult, ServiceSpec } from "@cairn/host-service";
import { createWslHolderRuntime } from "../src/setup-readiness-runtime.ts";
import { HOST_FORMS, LEGACY_FORMS, legacyTaskText } from "./support/windows-task-definitions.mts";

const PREVIOUS = LEGACY_FORMS.always!;
const HOST = HOST_FORMS.always!;
const NAME = "cairn-wsl-holder";
const SPEC: ServiceSpec = {
  target: { kind: "windows-task", taskName: NAME }, program: "C:\\wsl", arguments: ["--exec", "sleep", "infinity"], workingDirectory: "D:\\fixture-home",
  environment: {}, agentCommands: [], run: { kind: "always" },
};

type Live = Readonly<{ definitions: readonly ServiceDefinition[]; loaded: boolean; running: boolean; health?: AssetHealth }> | undefined;

/** A holder task the test scripts; this release renders the host form. A replace installs it running and intact. */
function holderWorld(initial: Live, rendered: readonly ServiceDefinition[] = HOST) {
  const world = { live: initial, calls: [] as string[], replaceOutcome: "replaced" as ServiceResult["outcome"] };
  const done = (outcome: ServiceResult["outcome"]): ServiceResult => ({ outcome, name: NAME, definitionPath: "x", path: "" }) as ServiceResult;
  const manager: ServiceManager = {
    render: () => Promise.resolve({ status: "rendered", name: NAME, definitions: rendered }),
    inspect: (): Promise<ServiceInspection> => Promise.resolve(world.live === undefined ? { status: "absent", name: NAME }
      : { status: "present", name: NAME, definitions: world.live.definitions, loaded: world.live.loaded, running: world.live.running, ...(world.live.health === undefined ? {} : { assetHealth: world.live.health }) }),
    register: () => { world.calls.push("register"); world.live = { definitions: rendered, loaded: true, running: true, ...(rendered === HOST ? { health: { host: "ok" as const } } : {}) }; return Promise.resolve(done("registered")); },
    replace: () => {
      world.calls.push("replace");
      if (world.replaceOutcome === "replaced") world.live = { definitions: rendered, loaded: true, running: true, health: { host: "ok" } };
      return Promise.resolve(done(world.replaceOutcome));
    },
    remove: () => Promise.reject(new Error("unexpected remove")),
    start: () => Promise.reject(new Error("unexpected start")),
  };
  return { world, holder: createWslHolderRuntime(manager, SPEC) };
}

for (const [label, running] of [["running", true], ["stopped", false]] as const) void test(`a ${label} previous-action holder is replaced, not registered`, async () => {
  const { world, holder } = holderWorld({ definitions: PREVIOUS, loaded: running, running });
  assert.deepEqual(await holder.holder(), { state: "absent", reason: "Update WSL holder" });
  await holder.installHolder();
  assert.deepEqual(world.calls, ["replace"]);
  assert.equal((await holder.holder()).state, "done-and-ours");
});

void test("an intact current-form holder is done and nothing is replaced", async () => {
  const { world, holder } = holderWorld({ definitions: HOST, loaded: true, running: true, health: { host: "ok" } });
  assert.equal((await holder.holder()).state, "done-and-ours");
  await holder.installHolder();
  assert.deepEqual(world.calls, []);
});

void test("a holder on another action or trigger is a conflict and is never replaced", async () => {
  const { world, holder } = holderWorld({ definitions: LEGACY_FORMS.every!, loaded: true, running: true });
  assert.deepEqual(await holder.holder(), { state: "conflicting", reason: "WSL holder task differs" });
  await assert.rejects(holder.installHolder(), /WSL holder task differs/u);
  assert.deepEqual(world.calls, []);
});

void test("an absent holder registers, and an orphan launcher is accepted only when it is the rendered one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cai3086-holder-"));
  try {
    const launcher = { path: join(directory, "holder.ps1"), text: "launcher text" };
    const rendered = [{ path: PREVIOUS[0]!.path, text: legacyTaskText(launcher.path) }, launcher];
    const same = holderWorld(undefined, rendered);
    await writeFile(launcher.path, launcher.text);
    assert.deepEqual(await same.holder.holder(), { state: "absent", reason: "Install WSL holder" });
    await same.holder.installHolder();
    assert.deepEqual(same.world.calls, ["register"]);
    const other = holderWorld(undefined, rendered);
    await writeFile(launcher.path, "another launcher");
    assert.deepEqual(await other.holder.holder(), { state: "conflicting", reason: "WSL holder launcher differs" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
