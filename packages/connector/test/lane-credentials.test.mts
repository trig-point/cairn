import assert from "node:assert/strict";
import test from "node:test";
import { laneLoginContextMatches, LaneCredentialReadings } from "../src/lane-credentials.ts";
import type { AgentSignIn } from "../src/agent-sign-in.ts";

void test("lane login evidence follows the current binding and prefers launch preflight", async () => {
  const setup = { setup: "present", qualification: "allowed", authMode: "own-login" } as const;
  const started = Promise.withResolvers<void>();
  const firstStatus = Promise.withResolvers<AgentSignIn>();
  let calls = 0;
  let now = 100;
  let binding = "first";
  const readings = new LaneCredentialReadings(
    kind => kind === "claude" ? { reading: setup, binding } : undefined,
    () => { calls += 1; started.resolve(); return firstStatus.promise; },
    () => now,
  );
  const control = {};
  assert.equal(readings.sample(), undefined);
  readings.bind(control, 1);
  assert.deepEqual(readings.sample(), { claude: setup });
  await started.promise;
  readings.sample();
  assert.equal(calls, 1);
  const oldLaunch = readings.observeLaunch("claude");
  binding = "second";
  assert.deepEqual(readings.sample(), { claude: setup });
  const launch = readings.observeLaunch("claude");
  assert.ok(launch);
  launch("signed-out");
  oldLaunch?.("signed-in");
  firstStatus.resolve("signed-in");
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(readings.sample()?.claude?.login, { state: "signed-out", source: "launch-preflight", ageMs: 0 });
  assert.equal(calls, 1);
  now += 90_000;
  assert.equal(readings.sample()?.claude?.login, undefined);
  const priorGeneration = readings.observeLaunch("claude");
  readings.bind(control, 2);
  priorGeneration?.("signed-in");
  assert.equal(readings.sample()?.claude?.login, undefined);
});

void test("lane login status requires the pane and service to agree on the login context", () => {
  const environment = { HOME: "/fixture", PATH: "/fixture/bin", SHELL: "/fixture/shell" };
  const pane = { home: environment.HOME, path: environment.PATH, shell: environment.SHELL, cwd: "/fixture/work",
    executable: "/fixture/bin/codex", codexHome: "/fixture/codex", claudeHome: "/fixture/claude",
    claudeExecutable: "/fixture/bin/claude", claudeTokenAbsent: true, codexKeyAbsent: true };
  const codex = (reported: typeof pane | undefined) => laneLoginContextMatches("codex", reported, environment, pane.codexHome, pane.executable);
  assert.equal(codex(pane), true);
  assert.equal(codex({ ...pane, codexHome: "/fixture/other" }), false);
  assert.equal(codex({ ...pane, executable: "/fixture/other/codex" }), false);
  assert.equal(codex({ ...pane, codexKeyAbsent: false }), false);
  assert.equal(codex(undefined), false);
  const claude = (reported: typeof pane) => laneLoginContextMatches("claude", reported, environment, pane.claudeHome, pane.claudeExecutable);
  assert.equal(claude(pane), true);
  assert.equal(claude({ ...pane, claudeHome: "/fixture/other" }), false);
  assert.equal(claude({ ...pane, claudeTokenAbsent: false }), false);
});
